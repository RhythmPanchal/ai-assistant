import { runAgent } from "../../agent/agent.js";
import { startReaction } from "../../agent/reaction.js";
import { resolveUserByChannel } from "../../identity/userManager.js";
import { runWithUserContext } from "../../identity/userContext.js";
import { NO_REPLY } from "../../agent/instruction.js";
import { sendMessage, editMessage, startTyping, answerCallbackQuery, setMessageReaction } from "./sendMessage.js";
import { buildTurnFooter } from "./turnFooter.js";
import { getUserProfile } from "../../identity/userManager.js";
import { dismissCallbackHandler } from "../../connectors/oauth/dismissCallbackHandler.js";
import {
  parseReminderCallback,
  formatAnsweredReminder,
  REMINDER_CALLBACK_CODE as REMINDER_CODE,
} from "./reminderMessage.js";
import { recordReminderResponse } from "../../scheduler/reminderResponse.js";
import { userOnboardingJob, neverOnboarded } from "../../scheduler/jobs/userOnboardingJob.js";
import { createLoginLink } from "../../userRestAPI.js";

/**
 * Telegram's /start: what its Start button sends, optionally addressed to the
 * bot ("/start@RasmalaiBot") and optionally carrying a deep-link payload.
 */
export function isStartCommand(text) {
  return /^\/start(?:@\w+)?(?:\s|$)/i.test(String(text ?? "").trim());
}

/** /login or /dashboard — either asks for a link into the web dashboard. */
export function isLoginCommand(text) {
  return /^\/(login|dashboard)(?:@\w+)?(?:\s|$)/i.test(String(text ?? "").trim());
}


// Callback query format is per code, not one shape:
//   dismiss:<appName>:<userId>   the OAuth "do not ask again" button
//   rem:<done|missed>:<jobId>    a reminder's Done / Missed buttons
// codes: ["dismiss", "rem"]
export async function handleCallbackQuery(callbackQuery) {
  const { id: callbackQueryId, data, message } = callbackQuery;
  const chatId = message?.chat?.id;
  const messageId = message?.message_id;

  if (!data) {
    await answerCallbackQuery(callbackQueryId, "Something went wrong!");
    return;
  }

  const [code, appName] = data.split(":");

  // Identity comes from `from`, NOT from the userId embedded in callback_data.
  // That trailing field round-trips through the Telegram client, so trusting it
  // is the same mistake as trusting a userId the model supplied — the value is
  // whatever came back, not whatever we sent. from.id is the authenticated
  // sender, and it is what every other entry point resolves on.
  const externalId = callbackQuery.from?.id;
  if (!externalId) {
    console.warn("[handleCallbackQuery] no from.id — cannot attribute this to anyone");
    await answerCallbackQuery(callbackQueryId, "Something went wrong.");
    return;
  }

  const { userId } = await resolveUserByChannel("telegram", externalId, { address: chatId });

  // Reminders. Parsed strictly — an unrecognised shape falls through to the
  // unknown-code warning rather than being acted on half-understood.
  if (code === REMINDER_CODE) {
    const parsed = parseReminderCallback(data);
    if (!parsed) {
      console.warn(`[handleCallbackQuery] malformed reminder callback: ${data}`);
      await answerCallbackQuery(callbackQueryId, "Something went wrong.");
      return;
    }

    try {
      // userId comes from from.id above. The jobId in `data` is attacker-
      // supplied, so recordReminderResponse puts userId in the update FILTER —
      // a forged id matches nothing instead of writing to another user's row.
      const result = await runWithUserContext(
        { userId, channel: "telegram", address: chatId },
        () => recordReminderResponse(userId, parsed.jobId, parsed.verdict)
      );

      if (!result.success) {
        await answerCallbackQuery(callbackQueryId, result.message);
        return;
      }

      await answerCallbackQuery(
        callbackQueryId,
        result.status === "completed" ? "Marked done." : "Marked missed."
      );

      // Rewrite the message so the outcome is part of the transcript and the
      // buttons cannot be tapped again. Scrolling back next week should say
      // what happened, not show a live-looking pair of buttons.
      if (chatId && messageId) {
        await editMessage(
          chatId,
          messageId,
          formatAnsweredReminder(result.text, parsed.verdict),
          { reply_markup: { inline_keyboard: [] } }
        );
      }
    } catch (err) {
      console.error("[handleCallbackQuery] reminder response failed:", err);
      await answerCallbackQuery(callbackQueryId, "Something went wrong.");
    }
    return;
  }

  if (code === "dismiss") {
    try {
      await runWithUserContext(
        { userId, channel: "telegram", address: chatId },
        () => dismissCallbackHandler(appName, userId)
      );
      await answerCallbackQuery(callbackQueryId, "Got it, won't ask again.");
      if (chatId && messageId) {
        await editMessage(
          chatId,
          messageId,
          `Understood! I won't connect *${appName}* for now. You can always connect later by asking me.`,
          { reply_markup: { inline_keyboard: [] } }
        );
      }
    } catch (err) {
      console.error("[handleCallbackQuery] dismiss failed:", err);
      await answerCallbackQuery(callbackQueryId, "Something went wrong.");
    }
    return;
  }

  console.warn(`[handleCallbackQuery] Unknown callback code: ${code}`);
  await answerCallbackQuery(callbackQueryId);
}

/**
 * Start the reaction to a message. Null for what is never reacted to: commands,
 * and messages with no sender.
 *
 * Does not resolve the user. That would use up the isNew flag, and a new user
 * would never be onboarded.
 */
function reactToTelegramMessage({ chat, message_id, from, text }) {
  if (!from?.id || isStartCommand(text) || isLoginCommand(text)) return null;
  return startReaction(text, (emoji) => setMessageReaction(chat.id, message_id, emoji));
}

export async function handleTelegramMessage(message) {
  // chatId is the ADDRESS replies go to. It is NOT the identity: in a group
  // it is the group's id, shared by everyone in it.
  const chatId = message.chat.id;
  const text = message.text;

  // Channel posts and service messages carry no sender. Nothing here can be
  // attributed to a person, so there is nobody to answer as.
  const externalId = message.from?.id;
  if (!externalId) {
    console.warn("[handleTelegramMessage] update has no message.from — ignoring");
    return;
  }

  // Telegram's native "typing…" badge, nothing in the transcript. See
  // startTyping for why the "Processing..." placeholder was removed.
  const typing = startTyping(chatId);
  const reaction = reactToTelegramMessage(message);

  try {
    // from.id, never chat.id — see resolveUserByChannel.
    const { userId, isNew } = await resolveUserByChannel("telegram", externalId, {
      address: chatId,
      displayName: message.from?.first_name ?? null,
    });

    if (isNew) console.log(`[handleTelegramMessage] first contact — allocated userId ${userId}`);

    // /start, or anyone's very first message, opens onboarding. /start is the
    // whole turn: the job sends the welcome (first time only) and the first
    // question. A first message that is anything else — "spent 200 on lunch" —
    // still gets handled: the flow is opened and welcomed without a question,
    // and the agent turn below answers it and asks the question itself.
    //
    // "First message" means first since onboarding existed: an account made
    // before it, never welcomed, is onboarded on its next message too. A failed
    // lookup costs the onboarding, never the message.
    if (isLoginCommand(text)) {
      let link = null;
      try {
        link = createLoginLink(userId);
      } catch (err) {
        console.error("[handleTelegramMessage] dashboard link unavailable:", err.message);
      }

      await sendMessage(chatId, link
        ? [
            "*Your dashboard link*",
            "",
            `[Open Rasmalai](${link.url})`,
            "",
            `The link expires in ${link.minutes} minutes. Don't forward it — it signs in as you.`,
          ].join("\n")
        : "The dashboard isn't set up on this server yet, so I can't send you a link. Nothing is wrong on your side.");
      return;
    }

    const start = isStartCommand(text);
    const firstContact = isNew || (!start && neverOnboarded(await getUserProfile(userId).catch(() => null)));
    if (start || firstContact) {
      await runWithUserContext(
        { userId, channel: "telegram", address: chatId },
        () => userOnboardingJob({ userId, chatId, askQuestion: start })
      );
      if (start) return;
    }

    // The trust boundary. This is the only place in a user turn where identity
    // is established from something authenticated, so it is the only place the
    // context may be bound. Everything runAgent touches — the loop, every tool,
    // every query underneath — reads userId from here instead of being told it.
    const { text: reply, metrics } = await runWithUserContext(
      { userId, channel: "telegram", address: chatId },
      () => runAgent(userId, text, "telegram", null, { reaction })
    );
    console.log("RUN AGENT COMPLETED WITH THIS REPLY");

    // The agent decided nothing needs saying. It is already recorded in
    // chatHistory; here it means going quiet rather than sending the sentinel
    // to the user as text. With no placeholder there is nothing to clean up.
    if (reply?.trim() === NO_REPLY) {
      console.log("[handleTelegramMessage] NO_REPLY — closing silently");
      return;
    }

    // The profile decides the currency the cost is written in. A lookup failure
    // is not worth losing the reply over — the footer just falls back to USD.
    let profile = null;
    try {
      profile = await getUserProfile(userId);
    } catch (err) {
      console.warn("[handleTelegramMessage] profile lookup failed, footer defaults to USD:", err.message);
    }

    await sendMessage(chatId, reply, {
      footer: buildTurnFooter(metrics, { profile, locale: profile?.locale }),
    });
  } catch (error) {
    console.error("[handleTelegramMessage] error:", error);

    // Plain sentences, no MarkdownV2 escapes. The renderer strips stray
    // backslashes, but writing them here only ever risked them reaching the
    // user as literal characters.
    const errorReply = [
      "*Something went wrong.*",
      "",
      "I hit an unexpected error handling that. Try again in a moment — if it keeps happening, it is worth reporting.",
      "",
      `\`${String(error.message || error).slice(0, 200)}\``,
    ].join("\n");

    await sendMessage(chatId, errorReply);
  } finally {
    // finally, not per-branch: an early return or a throw from sendMessage would
    // otherwise leave the 4s interval running for the life of the process.
    typing.stop();
  }
}