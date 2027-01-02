/**
 * Hand-run:  node src/test/testTelegramSend.js
 *
 * Guards the Telegram send path — chunking, keyboard placement, the typing
 * indicator, and the refusal to send nothing. `fetch` is stubbed, so this makes
 * no network calls and needs no .env; the token is set before the import so the
 * module's API URL builds.
 *
 * The case that matters most is the long reply. Telegram caps a message at 4096
 * characters and nothing used to check: an over-long reply failed, the only
 * fallback matched on "can't parse entities" so it never fired, and the user was
 * left looking at a placeholder that never resolved.
 */
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "TEST_TOKEN";

let passed = 0;
const failures = [];

function ok(name, condition, detail = "") {
    if (condition) passed++;
    else failures.push(`${name}${detail ? `\n     ${detail}` : ""}`);
}

// ------------------------------------------------------------ fetch stub ----
const calls = [];
let nextResponse = () => ({ ok: true, result: { message_id: calls.length } });

globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: String(url).split("/").pop(), body });
    return { json: async () => nextResponse(body) };
};

const { sendMessage, editMessage, startTyping, setMessageReaction } = await import("../tools/telegram/sendMessage.js");

const reset = () => { calls.length = 0; };
const sends = () => calls.filter(c => c.method === "sendMessage");
const rendered = (text) => String(text).replace(/<[^>]+>/g, "").length;

// ------------------------------------------------------- an ordinary reply --

reset();
await sendMessage(123, "*Logged.* Spend 4820 < 6000 cap.");
ok("a short reply is exactly one message", sends().length === 1, `got ${sends().length}`);
ok("it is sent as HTML", sends()[0].body.parse_mode === "HTML");
ok("its comparison is escaped",
    sends()[0].body.text === "<b>Logged.</b> Spend 4820 &lt; 6000 cap.",
    sends()[0].body.text);
ok("link previews are suppressed", sends()[0].body.link_preview_options?.is_disabled === true);

// ------------------------------------------------------------ long replies --

const long = Array.from({ length: 400 }, (_, i) => `Line ${i} filler text here to add some length.`).join("\n");

reset();
await sendMessage(123, long);
ok("a long reply is split", sends().length > 1, `got ${sends().length}`);
ok("every chunk is under the 4096 cap",
    sends().every(c => rendered(c.body.text) <= 4096),
    `max = ${Math.max(...sends().map(c => rendered(c.body.text)))}`);
ok("no chunk is empty", sends().every(c => c.body.text.trim().length > 0));

// A keyboard repeated on every chunk would be tapped on the wrong one, and one
// buried mid-reply is worse than none.
reset();
await sendMessage(123, long, { reply_markup: { inline_keyboard: [] } });
const keyed = sends().filter(c => c.body.reply_markup);
ok("reply_markup appears exactly once", keyed.length === 1, `got ${keyed.length}`);
ok("reply_markup is on the final chunk", !!sends().at(-1).body.reply_markup);

// ---------------------------------------------------------------- footer ---
// The turn footer rides on the LAST message only. Repeating it under every
// chunk of a split reply would triple the noise for the same information.

const FOOTER = "gemini-3.5-flash-lite \u00b7 3.2s \u00b7 ~\u20b90.35";

reset();
await sendMessage(123, "*Logged.* Dinner 2100 kcal.", { footer: FOOTER });
ok("a short reply still sends one message with a footer", sends().length === 1, `got ${sends().length}`);
// blockquote, not italic: it is the only thing in Telegram's HTML mode that
// renders genuinely smaller text on mobile (Android fontSize-2, iOS -1pt).
ok("the footer is in a blockquote and separated",
    sends()[0].body.text.endsWith(`\n\n<blockquote>${FOOTER}</blockquote>`),
    sends()[0].body.text);

// Clients only collapse a quote past 3 WRAPPED lines. A one-line footer must
// never be long enough to earn an expand chevron.
ok("the footer is a single short line, so no expand affordance appears",
    !FOOTER.includes("\n") && FOOTER.length <= 78, `${FOOTER.length} chars`);

reset();
await sendMessage(123, long, { footer: FOOTER });
const footered = sends().filter(c => c.body.text.includes("<blockquote>"));
ok("a split reply carries the footer exactly once", footered.length === 1, `got ${footered.length}`);
ok("and it is on the last message", sends().at(-1).body.text.includes(`<blockquote>${FOOTER}</blockquote>`));
ok("earlier chunks carry no footer", sends().slice(0, -1).every(c => !c.body.text.includes("<blockquote>")));
ok("the footer does not push any chunk over the cap",
    sends().every(c => rendered(c.body.text) <= 4096),
    `max = ${Math.max(...sends().map(c => rendered(c.body.text)))}`);

// `footer` is ours, not Telegram's — it must never reach the API as a field.
ok("footer is not forwarded to the Telegram API", sends().every(c => c.body.footer === undefined));

// A model name with markup characters must not be re-read as markup.
reset();
await sendMessage(123, "done", { footer: "a_b*c <x> & y" });
ok("the footer is escaped, not rendered",
    sends()[0].body.text.includes("<blockquote>a_b*c &lt;x&gt; &amp; y</blockquote>"),
    sends()[0].body.text);

// No footer given: nothing extra, and no stray blank lines.
reset();
await sendMessage(123, "plain reply");
ok("no footer means no blockquote wrapper", !sends()[0].body.text.includes("<blockquote>"));
ok("no footer means no trailing blank line", sends()[0].body.text === "plain reply");

// The footer can always be appended: a chunk is capped at CHUNK_BUDGET (3900
// source chars, and rendering only shrinks), the footer at MAX_FOOTER_CHARS
// (78), plus a blank line — 3980 at worst against a 4096 cap. sendMessage keeps
// an overflow branch anyway, in case either budget is ever raised; this asserts
// the arithmetic that currently makes it unreachable.
reset();
await sendMessage(123, "x".repeat(3890), { footer: FOOTER });
ok("a maximal chunk plus a footer still fits one message",
    sends().length === 1 && rendered(sends()[0].body.text) <= 4096,
    `${sends().length} msg(s), ${rendered(sends()[0].body.text)} chars`);
ok("and the footer is on it", sends()[0].body.text.includes(`<blockquote>${FOOTER}</blockquote>`));

reset();
await sendMessage(123, long, { footer: FOOTER, reply_markup: { inline_keyboard: [] } });
ok("footer and keyboard coexist on the final chunk",
    sends().at(-1).body.text.includes("<blockquote>") && !!sends().at(-1).body.reply_markup);

// Telegram cannot nest blockquotes, and the reply may legitimately contain one.
reset();
await sendMessage(123, "> they said Friday\n> and it is Friday", { footer: FOOTER });
ok("a reply that already quotes does not nest the footer inside it",
    !/<blockquote>[^<]*<blockquote>/.test(sends()[0].body.text),
    sends()[0].body.text);
ok("both quotes are present and siblings",
    (sends()[0].body.text.match(/<blockquote>/g) || []).length === 2,
    sends()[0].body.text);

// ---------------------------------------------------------- nothing to say --

reset();
const empty = await sendMessage(123, "   ");
ok("whitespace-only text sends nothing", sends().length === 0, `got ${sends().length}`);
ok("and reports not-ok", empty.ok === false);

// ------------------------------------------------------------- the fallback --
// With escaping fixed this should be unreachable, but a message that fails to
// send is invisible to the user AND the logs, so anything that is not a rate
// limit earns one plain-text retry.

reset();
let first = true;
nextResponse = () => {
    if (first) { first = false; return { ok: false, error_code: 400, description: "Bad Request: can't parse entities" }; }
    return { ok: true, result: { message_id: 1 } };
};
await sendMessage(123, "*hi* there");
ok("a rejected message is retried once as plain text", sends().length === 2, `got ${sends().length}`);
ok("the retry drops parse_mode", sends()[1].body.parse_mode === undefined);
ok("the retry carries readable prose, not tags",
    sends()[1].body.text === "hi there",
    sends()[1].body.text);

// A 429 must NOT be retried — the message would arrive twice once the limit
// clears.
reset();
nextResponse = () => ({ ok: false, error_code: 429, description: "Too Many Requests" });
await sendMessage(123, "hello");
ok("a rate limit is not retried", sends().length === 1, `got ${sends().length}`);

nextResponse = () => ({ ok: true, result: { message_id: 1 } });

// ---------------------------------------------------------------- editing ---

reset();
await editMessage(123, 55, "Understood! I won't connect *gCalendar* for now.", {
    reply_markup: { inline_keyboard: [] },
});
const edits = calls.filter(c => c.method === "editMessageText");
ok("an edit is a single call", edits.length === 1);
ok("the edit keeps its message id", edits[0].body.message_id === 55);
ok("the edit renders its markdown", edits[0].body.text.includes("<b>gCalendar</b>"), edits[0].body.text);

// ------------------------------------------------------------ typing badge --

reset();
const typing = startTyping(123);
await new Promise(r => setTimeout(r, 50));
typing.stop();
const actions = calls.filter(c => c.method === "sendChatAction");
ok("typing starts immediately, without a 4s wait", actions.length === 1, `got ${actions.length}`);
ok("it is the typing action", actions[0].body.action === "typing");

const afterStop = calls.length;
await new Promise(r => setTimeout(r, 120));
ok("stop() is idempotent and silences further pings", calls.length === afterStop);
typing.stop();

// No placeholder message is ever posted — that is the whole point of the change.
ok("startTyping posts nothing to the transcript",
    calls.every(c => c.method !== "sendMessage"));

// --------------------------------------------------------------- reactions --

reset();
const accepted = await setMessageReaction(123, 55, "\u2764");
ok("a reaction is one setMessageReaction call", calls.length === 1 && calls[0].method === "setMessageReaction");
ok("it names the message and carries one emoji",
    JSON.stringify(calls[0].body) === JSON.stringify({
        chat_id: 123, message_id: 55, reaction: [{ type: "emoji", emoji: "\u2764" }],
    }),
    JSON.stringify(calls[0].body));
ok("an accepted reaction reports true", accepted === true);

reset();
nextResponse = () => ({ ok: false, error_code: 400, description: "Bad Request: REACTION_INVALID" });
ok("a refused reaction reports false", await setMessageReaction(123, 55, "\u2764") === false);
ok("and is not retried", calls.length === 1, `got ${calls.length}`);

const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => warnings.push(args.join(" "));
nextResponse = () => { throw new Error(`fetch failed: https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/x`); };
ok("a network failure reports false instead of throwing", await setMessageReaction(123, 55, "\u2764") === false);
console.warn = realWarn;
ok("and the token stays out of the log",
    warnings.length === 1 && !warnings[0].includes(process.env.TELEGRAM_BOT_TOKEN),
    "the warning is missing or contains the token");

nextResponse = () => ({ ok: true, result: { message_id: 1 } });

// ------------------------------------------------------------------ report --

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
    console.error("\nFAILURES:\n");
    failures.forEach((f, i) => console.error(`  ${i + 1}. ${f}\n`));
    process.exit(1);
}
console.log("Telegram send path holds.\n");
