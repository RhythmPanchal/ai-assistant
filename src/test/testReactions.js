/**
 * Hand-run:  node src/test/testReactions.js
 *
 * Emoji reactions from the message arriving to the stored turn: the real
 * poller, Telegram handler, admin router, runAgent, morning job and MongoDB.
 * Only the edges are fake. Anthropic and Telegram are stubbed at fetch, so the
 * real SDK builds the request, and the main answer is stubbed at the provider
 * chain. A request to any host or Telegram method not stubbed here fails the run.
 *
 * Uses its own throwaway database, dropped at the start and the end.
 */
import "dotenv/config";
import assert from "node:assert";
import express from "express";
import { anthropicEvents, streamResponse } from "./support/streams.js";

process.env.MONGODB_DB_NAME = "Rasmalai-test-reactions";
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.CLAUDE_API_KEY = "test-key";
process.env.ADMIN_API_TOKEN = "test-admin";

// ── the outside world ─────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Never answers, and fails only when the caller's own time limit aborts it. */
const hang = (signal) => new Promise((_, reject) =>
    signal?.addEventListener("abort", () => reject(signal.reason)));

function gate() {
    let open;
    const opened = new Promise(r => { open = r; });
    return { open, opened };
}

const events = [];      // everything that happened, in order
const unexpected = [];  // requests nobody stubbed, and errors nobody caught
let picker, telegram, answer, updates;

const note = (kind, detail = {}) => { const e = { kind, at: Date.now(), ...detail }; events.push(e); return e; };
const all = (kind) => events.filter(e => e.kind === kind);

globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? input);
    if (url.hostname === "127.0.0.1") return realFetch(input, init);

    if (url.hostname === "api.anthropic.com") {
        const body = JSON.parse(init.body);
        const text = body.messages.at(-1).content;
        note("pick", { body, text });
        const said = await picker({ text, signal: init.signal });
        if (said instanceof Response) return said;
        return streamResponse(anthropicEvents({
            model: body.model, content: said ? [{ type: "text", text: said }] : [], usage: { input_tokens: 500, output_tokens: 5 },
        }));
    }

    if (url.hostname === "api.telegram.org") {
        const method = url.pathname.split("/").pop();
        const body = init.body ? JSON.parse(init.body) : null;
        if (method === "getUpdates") {
            const result = updates.shift();
            return result ? json({ ok: true, result }) : new Promise(() => {});
        }
        if (["setMessageReaction", "sendMessage", "sendChatAction", "answerCallbackQuery"].includes(method)) {
            const event = note(method, { body });
            const reply = await telegram({ method, body, signal: init.signal });
            event.done = Date.now();
            return json(reply ?? { ok: true, result: method === "sendMessage" ? { message_id: 1 } : true });
        }
    }

    unexpected.push(`unstubbed request to ${url.hostname}`);
    throw new Error(`unstubbed request to ${url.hostname}`);
};
process.on("uncaughtException", (e) => unexpected.push(`uncaught: ${e.message}`));
process.on("unhandledRejection", (e) => unexpected.push(`unhandled: ${e?.message}`));

const { pickReaction, startReaction } = await import("../agent/reaction.js");
const { handleTelegramMessage, handleCallbackQuery } = await import("../tools/telegram/telegramHandler.js");
const { startTelegramPolling } = await import("../tools/telegram/telegramPoller.js");
const { goodMorningJob } = await import("../scheduler/jobs/goodMorningJob.js");
const { ProviderManager } = await import("../agent/llm/createProvider.js");
const { LLMResponse, ToolCall } = await import("../agent/llm/BaseLLMProvider.js");
const { ToolResult } = await import("../agent/tools/BaseTool.js");
const { WORK_DONE_REPLY } = await import("../agent/agent.js");
const { NO_REPLY } = await import("../agent/instruction.js");
const { default: toolRegistry } = await import("../agent/tools/definitions/index.js");
const { resolveUserByChannel } = await import("../identity/userManager.js");
const { personalDayOf, dayScope } = await import("../tools/mongo/dateUtils.js");
const { default: adminRouter } = await import("../adminRestAPI.js");
const { getDB } = await import("../tools/mongo/mongoClient.js");

const wire = [];
ProviderManager.prototype.chatWithFallback = async function (messages) {
    wire.push(JSON.parse(JSON.stringify(messages)));
    note("answer", { text: messages.at(-1).content });
    const said = await answer({ text: messages.at(-1).content, step: wire.length });
    const res = said instanceof LLMResponse ? said : new LLMResponse({ text: said });
    res.provider = res.model = "stub";
    return res;
};
toolRegistry.execute = async () => new ToolResult(true, "Saved.", {});

const logs = [];
for (const level of ["log", "warn", "error"]) {
    console[level] = (...args) => logs.push(args.map(a => a?.stack ?? String(a)).join(" "));
}
const print = (line) => process.stdout.write(`${line}\n`);
const reactionLogs = () => logs.filter(l => l.startsWith("[reaction]"));

// ── the database ──────────────────────────────────────────────────────────

const db = await getDB();
if (db.databaseName !== "Rasmalai-test-reactions") throw new Error(`refusing to write to ${db.databaseName}`);
await db.dropDatabase();

const PERSON = 990001;
const { userId: USER } = await resolveUserByChannel("telegram", PERSON, { address: PERSON, displayName: "Test" });
await db.collection("users").updateOne({ userId: USER }, { $set: { onboardedAt: new Date() } });

const chats = db.collection("chatHistory");
const turns = (userId = USER) => chats.find({ userId }).sort({ _id: 1 }).toArray();
const userMessage = (turn) => turn.messages.find(m => m.role === "user");

let nextId = 100;
const say = (text, from = PERSON) => ({
    message_id: nextId++, chat: { id: from }, from: { id: from, first_name: "Test" }, text,
});
/** Send one Telegram message through the real handler, and read back what was stored. */
async function send(text, from) {
    const message = say(text, from);
    await handleTelegramMessage(message);
    return { message, turn: (await turns()).at(-1) };
}
const until = async (check, what, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (await check()) return;
    throw new Error(`waited ${ms}ms for ${what}`);
};

const sentTexts = () => all("sendMessage").map(e => e.body.text);
const putOn = () => all("setMessageReaction").map(e => e.body.reaction[0].emoji);
const refuse = { ok: false, error_code: 400, description: "Bad Request: REACTION_INVALID" };
/** Answer reactions with fn(how many came before), everything else normally. */
const reactionsAnswer = (fn) => ({ method, signal }) =>
    method === "setMessageReaction" ? fn(putOn().length - 1, signal) : undefined;

const HEART = "\u2764";
const EMOJI = {
    ok: "\u{1F44D}", look: "\u{1F440}", love: HEART, yay: "\u{1F389}",
    laugh: "\u{1F923}", sad: "\u{1F622}", cry: "\u{1F62D}", hug: "\u{1F917}",
};

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ── choosing ──────────────────────────────────────────────────────────────

test("AC1 each keyword maps to its exact codepoints, whatever its case, spacing or full stop", async () => {
    for (const [keyword, emoji] of Object.entries(EMOJI)) {
        for (const said of [keyword, keyword.toUpperCase(), ` ${keyword}.\n`]) {
            picker = () => said;
            const got = await pickReaction("hello");
            assert.strictEqual(got?.emoji, emoji, JSON.stringify(said));
            assert.ok(got.at instanceof Date);
        }
    }
});

test("AC2 none is a choice, not a failure", async () => {
    picker = () => "None.";
    assert.strictEqual(await pickReaction("ok"), null);
    assert.strictEqual(reactionLogs().length, 1);
    assert.match(reactionLogs()[0], /none/);
    assert.doesNotMatch(reactionLogs()[0], /failed/);
});

test("AC3 anything that is not a keyword is a failure, never an emoji", async () => {
    for (const said of ["\u{1F525}", "happy", "I would pick yay", "ok none", "", "toString", "__proto__"]) {
        logs.length = 0;
        picker = () => said;
        assert.strictEqual(await pickReaction("hello"), null, JSON.stringify(said));
        assert.match(reactionLogs().join(), /failed/, JSON.stringify(said));
    }
});

test("AC4 an error, a 429, a hang or no key gives nothing in time, from one request at most", async () => {
    const key = process.env.CLAUDE_API_KEY;
    const cases = {
        "network error": () => { throw new TypeError("fetch failed"); },
        429: () => json({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }, 429),
        500: () => json({ type: "error", error: { type: "api_error", message: "oops" } }, 500),
        "a hang that ignores the abort": () => new Promise(() => {}),
        "no key": null,
    };
    for (const [name, behaviour] of Object.entries(cases)) {
        events.length = logs.length = 0;
        picker = behaviour;
        if (!behaviour) delete process.env.CLAUDE_API_KEY;
        const startedAt = Date.now();
        try {
            assert.strictEqual(await pickReaction("private words"), null, name);
        } finally {
            process.env.CLAUDE_API_KEY = key;
        }
        assert.ok(Date.now() - startedAt < 4500, `${name} took ${Date.now() - startedAt}ms`);
        assert.strictEqual(all("pick").length, behaviour ? 1 : 0, `${name}: requests`);
        assert.match(reactionLogs().join(), /failed/, name);
        assert.ok(!logs.join().includes("private words") && !logs.join().includes(key), `${name}: log is clean`);
    }
});

test("AC5 the request is small: no thinking, no tools, no history, 1,000 characters of message", async () => {
    picker = () => "ok";
    await pickReaction("q".repeat(5000));
    const { body } = all("pick")[0];
    assert.strictEqual(body.model, "claude-haiku-5-5");
    assert.deepStrictEqual(body.thinking, { type: "disabled" });
    assert.ok(!("tools" in body));
    assert.strictEqual(body.messages.length, 1);
    const sent = body.messages[0].content;
    assert.strictEqual(sent.match(/q+/)[0].length, 1000);

    // The limit falling inside an emoji must not leave half of it, which the API refuses.
    await pickReaction(`${"q".repeat(999)}\u{1F389}`);
    assert.ok(all("pick")[1].text.isWellFormed());
});

test("onResult tells a chosen none from a failure, once per pick, and cannot break the pick", async () => {
    const cases = [
        ["love", "picked", HEART],
        ["none", "none", null],
        ["banana", "failed", null],
        [json({}, 500), "failed", null],
    ];
    for (const [said, outcome, emoji] of cases) {
        picker = () => said;
        const seen = [];
        const got = await pickReaction("hello", { onResult: (r) => seen.push(r) });
        assert.strictEqual(got?.emoji ?? null, emoji, outcome);
        assert.deepStrictEqual(seen.map(r => r.outcome), [outcome]);
        assert.strictEqual(typeof seen[0].reason, outcome === "failed" ? "string" : "object");
        assert.ok(Number.isFinite(seen[0].latencyMs));
    }
    picker = () => "love";
    const got = await pickReaction("hello", { onResult: () => { throw new Error("boom"); } });
    assert.strictEqual(got.emoji, HEART);
});

// ── Telegram ──────────────────────────────────────────────────────────────

test("AC7 AC8 AC21 the emoji is on that message before the reply, and stored on it", async () => {
    const pick = gate(), reply = gate();
    picker = async () => { await pick.opened; return "love"; };
    answer = async () => { await reply.opened; return "You're welcome!"; };

    const message = say("thank you so much");
    const handled = handleTelegramMessage(message);
    await until(() => all("pick").length && all("answer").length, "both to start while neither has finished");
    pick.open();
    await until(() => all("setMessageReaction").length, "the reaction");
    assert.strictEqual(all("sendMessage").length, 0, "the answer is still being written");
    reply.open();
    await handled;

    assert.deepStrictEqual(all("setMessageReaction").map(e => e.body), [{
        chat_id: PERSON, message_id: message.message_id, reaction: [{ type: "emoji", emoji: HEART }],
    }]);
    assert.strictEqual(all("sendMessage").length, 1);
    const turn = (await turns()).at(-1);
    assert.strictEqual(userMessage(turn).reaction.emoji, HEART);
    assert.ok(userMessage(turn).reaction.at instanceof Date);
    assert.deepStrictEqual(Object.keys(userMessage(turn).reaction).sort(), ["at", "emoji"]);
    assert.strictEqual(turn.messages.filter(m => "reaction" in m).length, 1);
});

test("AC9 AC22 a text reply with no pick gets no emoji, no thumbs up and no field", async () => {
    for (const said of ["none", "banana"]) {
        events.length = 0;
        picker = () => said;
        answer = () => "Sure, 9pm.";
        const { turn } = await send("9pm");
        assert.deepStrictEqual(putOn(), [], said);
        assert.strictEqual(sentTexts().length, 1);
        assert.match(sentTexts()[0], /Sure, 9pm\./);
        assert.ok(turn.messages.every(m => !("reaction" in m)), said);
        assert.ok(!("reaction" in turn));
    }
});

test("AC10 commands, senderless messages and button taps are never picked for", async () => {
    picker = () => "ok";
    answer = () => "How old are you, if I may ask?";
    for (const command of ["/start", "/start@SomeBot payload", "/login", "/dashboard"]) {
        events.length = 0;
        await handleTelegramMessage(say(command));
        assert.strictEqual(all("pick").length + putOn().length, 0, command);
        assert.ok(sentTexts().length >= 1, `${command} still answers`);
    }
    events.length = 0;
    await handleTelegramMessage({ message_id: 1, chat: { id: -5 }, text: "channel post" });
    assert.strictEqual(events.length, 0);
    await handleCallbackQuery({ id: "q", data: "unknown:1:2", message: say("x") });
    assert.strictEqual(all("pick").length + putOn().length, 0);
    await db.collection("activeFlows").deleteMany({});
});

test("AC11 a refused or hanging reaction costs the reaction only", async () => {
    picker = () => "yay";
    answer = () => "Well done!";
    for (const behaviour of [() => refuse, (_, signal) => hang(signal), () => { throw new TypeError("fetch failed"); }]) {
        events.length = 0;
        telegram = reactionsAnswer(behaviour);
        const { turn } = await send("finished the report!");
        assert.deepStrictEqual(putOn(), [EMOJI.yay], "one attempt");
        assert.strictEqual(sentTexts().length, 1);
        assert.match(sentTexts()[0], /Well done!/);
        assert.ok(turn.messages.every(m => !("reaction" in m)));
    }
});

test("AC12 through the real poller, the second message waits for the first to be answered", async () => {
    picker = async () => { await sleep(30); return "ok"; };
    answer = async ({ text }) => { await sleep(150); return `Re: ${text}`; };
    const a = say("remind me to call mom"), b = say("and buy milk tomorrow");
    updates = [[{ update_id: 1, message: a }, { update_id: 2, message: b }]];
    startTelegramPolling(handleTelegramMessage, handleCallbackQuery);
    await until(() => all("sendMessage").length === 2 && all("sendMessage")[1].done, "both replies");

    assert.deepStrictEqual(
        events.filter(e => e.kind !== "sendChatAction" && e.kind !== "answer").map(e => e.kind),
        ["pick", "setMessageReaction", "sendMessage", "pick", "setMessageReaction", "sendMessage"]
    );
    assert.ok(all("pick")[1].at >= all("sendMessage")[0].done, "B is picked after A's reply was delivered");
    assert.deepStrictEqual(all("setMessageReaction").map(e => e.body.message_id), [a.message_id, b.message_id]);
});

test("AC13 a brand-new user is onboarded, and their first message is reacted to", async () => {
    const NEWCOMER = 990777;
    picker = () => "ok";
    answer = () => "Logged. How old are you?";
    const message = say("spent 200 on lunch", NEWCOMER);
    await handleTelegramMessage(message);

    const { userId } = await db.collection("userIdentity").findOne({ externalId: String(NEWCOMER) });
    assert.ok((await db.collection("users").findOne({ userId })).welcomedAt, "welcomed");
    assert.strictEqual(await db.collection("activeFlows").countDocuments({ userId }), 1, "onboarding is open");
    assert.strictEqual(sentTexts().length, 2, "the welcome, then the answer");
    assert.match(sentTexts()[0], /welcome/i);
    assert.match(sentTexts()[1], /Logged\./);
    assert.strictEqual(all("pick").length, 1);
    assert.deepStrictEqual(all("setMessageReaction").map(e => e.body.message_id), [message.message_id]);
    assert.strictEqual(userMessage((await turns(userId)).at(-1)).reaction.emoji, EMOJI.ok);
});

test("a turn that fails gets the error message and no thumbs up", async () => {
    picker = () => "none";
    answer = () => { throw new Error("model is down"); };
    const before = (await turns()).length;
    await send("hello");
    assert.deepStrictEqual(putOn(), []);
    assert.match(sentTexts()[0], /Something went wrong/);
    assert.strictEqual((await turns()).length, before);
});

// ── a silent agent ────────────────────────────────────────────────────────

test("AC14 a silent turn keeps the emoji already there", async () => {
    picker = () => "love";
    answer = () => ` ${NO_REPLY}\n`;
    const { turn } = await send("thank you, really");
    assert.deepStrictEqual(putOn(), [HEART]);
    assert.strictEqual(sentTexts().length, 0);
    assert.strictEqual(userMessage(turn).reaction.emoji, HEART);
    assert.ok(!logs.join().includes("fallback"));
});

test("AC26 a silent turn with no pick gets one saved thumbs up", async () => {
    for (const behaviour of [() => "none", () => "banana", () => json({}, 500), () => new Promise(() => {})]) {
        events.length = logs.length = 0;
        picker = behaviour;
        answer = () => ` ${NO_REPLY}\n`;
        const before = (await turns()).length;
        const { message, turn } = await send("ok");
        assert.deepStrictEqual(all("setMessageReaction").map(e => [e.body.message_id, e.body.reaction[0].emoji]),
            [[message.message_id, EMOJI.ok]]);
        assert.strictEqual(sentTexts().length, 0);
        assert.strictEqual(userMessage(turn).reaction.emoji, EMOJI.ok);
        assert.ok(userMessage(turn).reaction.at instanceof Date);
        assert.strictEqual((await turns()).length, before + 1);
        assert.match(reactionLogs().join("\n"), /fallback/);
        assert.strictEqual(all("pick").length, 1, "no second model request");
    }
});

test("AC27 a silent turn tries the thumbs up once after a refusal", async () => {
    picker = () => "yay";
    answer = () => NO_REPLY;

    telegram = reactionsAnswer((earlier) => (earlier ? undefined : refuse));
    let { turn } = await send("done");
    assert.deepStrictEqual(putOn(), [EMOJI.yay, EMOJI.ok]);
    assert.strictEqual(userMessage(turn).reaction.emoji, EMOJI.ok);

    for (const second of [() => refuse, hang]) {
        events.length = 0;
        telegram = reactionsAnswer((earlier, signal) => (earlier ? second(signal) : refuse));
        const before = (await turns()).length;
        ({ turn } = await send("done"));
        assert.deepStrictEqual(putOn(), [EMOJI.yay, EMOJI.ok], "never a third attempt");
        assert.ok(turn.messages.every(m => !("reaction" in m)));
        assert.strictEqual((await turns()).length, before + 1, "the turn is still stored");
        assert.strictEqual(sentTexts().length, 0, "and nothing is said about it");
    }
});

test("AC28 an empty model answer counts as silence, unless a tool did the work", async () => {
    answer = () => "";
    for (const [said, emoji] of [["none", EMOJI.ok], ["sad", EMOJI.sad]]) {
        events.length = logs.length = 0;
        picker = () => said;
        const { turn } = await send("ok then");
        assert.deepStrictEqual(putOn(), [emoji]);
        assert.strictEqual(userMessage(turn).reaction.emoji, emoji);
        assert.strictEqual(sentTexts().length, 0);
        assert.match(logs.join("\n"), /empty response/);
    }

    events.length = wire.length = 0;
    picker = () => "none";
    answer = ({ step }) => step === 1
        ? new LLMResponse({ toolCalls: [new ToolCall("createRecord", { collectionName: "x", data: {} }, "c1")] })
        : "";
    const { turn } = await send("240");
    assert.deepStrictEqual(putOn(), [], "this turn did answer");
    assert.ok(sentTexts()[0].includes(WORK_DONE_REPLY.slice(0, 4)));
    assert.ok(turn.messages.every(m => !("reaction" in m)));
});

test("AC30 when everything hangs, a turn still ends inside its limits", async () => {
    const reactionHangs = reactionsAnswer((_, signal) => hang(signal));
    const timed = async (text) => {
        const startedAt = Date.now();
        await send(text);
        return Date.now() - startedAt;
    };

    // Typing never answers either. Nothing waits for it.
    telegram = ({ signal }) => hang(signal);
    picker = () => new Promise(() => {});
    answer = () => NO_REPLY;
    let ms = await timed("ok");
    assert.ok(ms < 10_500, `pick and Telegram hanging: ${ms}ms`);
    assert.deepStrictEqual(putOn(), [EMOJI.ok]);

    // The slowest path there is: a late pick, then two reactions that hang.
    events.length = 0;
    telegram = reactionHangs;
    picker = async () => { await sleep(3700); return "yay"; };
    ms = await timed("ok");
    assert.ok(ms < 10_500, `late pick, both reactions hanging: ${ms}ms`);
    assert.deepStrictEqual(putOn(), [EMOJI.yay, EMOJI.ok]);

    // A text reply is never held past 7s.
    events.length = 0;
    answer = () => "Nice.";
    const startedAt = Date.now();
    await send("done!");
    ms = all("sendMessage")[0].at - startedAt;
    assert.ok(ms < 7500, `text reply held ${ms}ms`);

    // An answer that comes later than the pick: 3s more at most.
    events.length = 0;
    picker = () => "none";
    let answeredAt;
    answer = async () => { await sleep(4500); answeredAt = Date.now(); return NO_REPLY; };
    await send("ok");
    ms = Date.now() - answeredAt;
    assert.ok(ms < 3500, `ended ${ms}ms after a late answer`);
});

// ── storage and jobs ──────────────────────────────────────────────────────

test("AC24 the next turn's prompt does not mention the reaction", async () => {
    picker = () => "laugh";
    answer = () => "Haha";
    await send("my boss called me mom lol");
    wire.length = 0;
    await send("anyway");
    const replayed = wire[0].find(m => m.content === "my boss called me mom lol");
    assert.ok(replayed, "the earlier message is in the prompt");
    assert.ok(wire[0].every(m => !("reaction" in m)));
    assert.ok(!JSON.stringify(wire[0].slice(1)).includes(EMOJI.laugh));
});

test("AC25 the morning job is never reacted to, even when it stays silent", async () => {
    picker = () => "love";
    for (const [said, sent] of [["Good morning! Here is a plan.", 1], [NO_REPLY, 0]]) {
        events.length = 0;
        await db.collection("activeFlows").deleteMany({ userId: USER });
        answer = () => said;
        await goodMorningJob({ userId: USER, timezone: "Asia/Kolkata" });
        assert.strictEqual(all("answer").length, 1, "the job ran");
        assert.strictEqual(all("pick").length + putOn().length, 0);
        assert.strictEqual(sentTexts().length, sent);
        const turn = (await turns()).at(-1);
        assert.strictEqual(turn.source, "goodMorningJob");
        assert.ok(turn.messages.every(m => !("reaction" in m)));
    }
    await db.collection("activeFlows").deleteMany({ userId: USER });
});

// ── the website ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json());
// A write just after end() is an uncaught error, but only if it lands in the same tick.
app.use((req, res, next) => {
    const write = res.write;
    res.write = function (...args) {
        if (res.writableEnded) unexpected.push("write after the response ended");
        return write.apply(this, args);
    };
    next();
});
app.use(adminRouter);
const server = app.listen(0, "127.0.0.1");
await new Promise(r => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}`;
const headers = { "content-type": "application/json", "x-admin-token": "test-admin" };
const post = (body, init = {}) => realFetch(`${base}/admin/chat`, { method: "POST", headers, body: JSON.stringify(body), ...init });

/** One parsed line per call; undefined once the response has closed. */
function lineReader(res) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    return async function next() {
        while (!buffer.includes("\n")) {
            const { done, value } = await reader.read();
            if (done) { assert.strictEqual(buffer, "", "ends on a whole line"); return undefined; }
            buffer += decoder.decode(value, { stream: true });
        }
        const end = buffer.indexOf("\n");
        const line = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        return line;
    };
}
async function streamed(message) {
    const next = lineReader(await post({ userId: USER, message, stream: true }));
    const lines = [];
    for (let line = await next(); line; line = await next()) lines.push(line);
    return lines;
}

test("AC15 AC21 the reaction line arrives while the answer is still being written", async () => {
    const reply = gate();
    picker = () => "yay";
    answer = async () => { await reply.opened; return "Well done!"; };
    const res = await post({ userId: USER, message: "finished the report!", stream: true });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/x-ndjson/);
    assert.strictEqual(res.headers.get("cache-control"), "no-cache, no-transform");
    assert.strictEqual(res.headers.get("x-accel-buffering"), "no");

    const next = lineReader(res);
    assert.deepStrictEqual(await next(), { type: "reaction", emoji: EMOJI.yay });
    reply.open();
    const last = await next();
    assert.deepStrictEqual(Object.keys(last), ["type", "userId", "reply", "metrics", "reaction"]);
    assert.strictEqual(last.type, "reply");
    assert.strictEqual(last.reply, "Well done!");
    assert.strictEqual(last.reaction.emoji, EMOJI.yay);
    assert.strictEqual(await next(), undefined, "then it closes");

    const saved = userMessage((await turns()).at(-1)).reaction;
    assert.strictEqual(saved.emoji, EMOJI.yay);
    assert.strictEqual(saved.at.toISOString(), last.reaction.at);
    assert.strictEqual(all("setMessageReaction").length + all("sendMessage").length, 0, "Telegram is not involved");
});

test("AC16 AC17 without stream it is one JSON body, and no pick means null", async () => {
    answer = () => "Hi there.";
    for (const [said, emoji] of [["love", HEART], ["none", null], ["banana", null]]) {
        picker = () => said;
        const res = await post({ userId: USER, message: "hello!" });
        assert.match(res.headers.get("content-type"), /^application\/json/);
        const body = await res.json();
        assert.deepStrictEqual(Object.keys(body), ["userId", "reply", "metrics", "reaction"]);
        assert.strictEqual(body.userId, USER);
        assert.strictEqual(body.reply, "Hi there.");
        assert.ok(body.metrics);
        assert.strictEqual(body.reaction?.emoji ?? null, emoji, said);

        const lines = await streamed("hello!");
        assert.deepStrictEqual(lines.map(l => l.type), emoji ? ["reaction", "reply"] : ["reply"], said);
        assert.strictEqual(lines.at(-1).reaction?.emoji ?? null, emoji);
    }
});

test("requests refused before the turn stay ordinary JSON, even with stream", async () => {
    picker = () => "ok";
    answer = () => "hi";
    const good = { userId: USER, message: "hi", stream: true };
    const cases = [
        [400, { ...good, userId: "abc" }],
        [400, { ...good, message: " " }],
        [404, { ...good, userId: 987654 }],
        [401, good, { headers: { "content-type": "application/json" } }],
        [401, good, { headers: { ...headers, "x-admin-token": "wrong" } }],
    ];
    for (const [status, body, init] of cases) {
        const res = await post(body, init);
        assert.strictEqual(res.status, status);
        assert.match(res.headers.get("content-type"), /^application\/json/);
        assert.ok((await res.json()).error);
    }
    delete process.env.ADMIN_API_TOKEN;
    const off = await post(good);
    process.env.ADMIN_API_TOKEN = "test-admin";
    assert.strictEqual(off.status, 503);
    assert.ok((await off.json()).error);
    assert.strictEqual(events.length, 0, "nothing was picked or answered");
});

test("AC18 a failed turn ends the stream with an error, and a later pick does no harm", async () => {
    const pick = gate();
    answer = () => { throw new Error("model is down"); };
    picker = async () => { await pick.opened; return "yay"; };
    assert.deepStrictEqual(await streamed("hello"), [{ type: "error", error: "model is down" }]);
    pick.open(); // the response is closed by now
    await sleep(100);
    assert.match(reactionLogs().join(), new RegExp(EMOJI.yay, "u"), "the pick did finish");

    picker = () => "yay";
    answer = async () => { await sleep(100); throw new Error("model is down"); };
    assert.deepStrictEqual((await streamed("hello")).map(l => l.type), ["reaction", "error"]);

    const res = await post({ userId: USER, message: "hello" });
    assert.strictEqual(res.status, 500);
    assert.deepStrictEqual(await res.json(), { error: "model is down" });
});

test("AC19 a second message for one user is picked for only when its own turn starts", async () => {
    const before = await chats.countDocuments({ userId: USER });
    let storedAtSecondPick;
    picker = async ({ text }) => {
        if (text.includes("second")) storedAtSecondPick = await chats.countDocuments({ userId: USER });
        return "ok";
    };
    answer = async ({ text }) => {
        await sleep(200);
        if (text === "second") await until(() => all("pick").length === 2, "the second pick beside its answer");
        return `Re: ${text}`;
    };
    const first = streamed("first");
    await until(() => all("answer").length === 1, "the first turn");
    const second = streamed("second");
    assert.strictEqual((await first).at(-1).reply, "Re: first");
    assert.strictEqual((await second).at(-1).reply, "Re: second");
    assert.strictEqual(storedAtSecondPick, before + 1, "the first turn was already stored");
    assert.match(all("pick")[0].text, /first/);
});

test("AC20 a client that leaves does not stop the turn", async () => {
    for (const leaveFirst of [false, true]) {
        const pick = gate(), reply = gate();
        picker = async () => { await pick.opened; return "hug"; };
        answer = async () => { await reply.opened; return "Rest well."; };
        const before = await chats.countDocuments({ userId: USER });
        const client = new AbortController();
        const res = await post({ userId: USER, message: "so tired", stream: true }, { signal: client.signal });
        if (!leaveFirst) { pick.open(); await lineReader(res)(); }
        client.abort();
        await sleep(100);
        pick.open();
        await sleep(50);
        reply.open();
        await until(async () => await chats.countDocuments({ userId: USER }) === before + 1, "the turn to be stored");
        assert.strictEqual(userMessage((await turns()).at(-1)).reaction.emoji, EMOJI.hug);
        assert.strictEqual((await realFetch(`${base}/admin/health`, { headers })).status, 200);
    }
});

test("AC29 a silent turn on the website always carries an emoji", async () => {
    answer = () => NO_REPLY;
    for (const [said, emoji] of [["none", EMOJI.ok], ["banana", EMOJI.ok], ["cry", EMOJI.cry]]) {
        picker = () => said;
        const lines = await streamed("ok");
        assert.deepStrictEqual(lines.map(l => l.type), ["reaction", "reply"]);
        assert.strictEqual(lines[0].emoji, emoji);
        assert.strictEqual(lines[1].reply, NO_REPLY);
        assert.strictEqual(lines[1].reaction.emoji, emoji);
        assert.strictEqual(userMessage((await turns()).at(-1)).reaction.emoji, emoji);

        const body = await (await post({ userId: USER, message: "ok" })).json();
        assert.strictEqual(body.reply, NO_REPLY);
        assert.strictEqual(body.reaction.emoji, emoji);
        assert.strictEqual(userMessage((await turns()).at(-1)).reaction.emoji, emoji);
    }
});

test("AC23 history returns the saved reaction, and null for everything older", async () => {
    await chats.deleteMany({ userId: USER });
    await chats.insertOne({
        userId: USER, conversationId: "old", source: "telegram", createdAt: new Date(Date.now() - 1),
        messages: [{ role: "user", content: "before", timestamp: new Date() }],
    });
    picker = () => "love";
    answer = () => "Any time.";
    await send("thank you so much");

    const { timeZone, dayStartHour } = dayScope(await db.collection("users").findOne({ userId: USER }));
    const date = personalDayOf(new Date(), { hour: dayStartHour, timeZone });
    const res = await realFetch(`${base}/admin/users/${USER}/history?date=${date}`, { headers });
    const [old, fresh] = (await res.json()).turns;
    assert.strictEqual(old.messages[0].reaction, null);
    assert.strictEqual(fresh.messages.find(m => m.role === "user").reaction.emoji, HEART);
    assert.ok(!isNaN(Date.parse(fresh.messages.find(m => m.role === "user").reaction.at)));
    assert.strictEqual(fresh.messages.find(m => m.role === "assistant").reaction, null);
});

test("startReaction never rejects, even when show throws", async () => {
    picker = () => "yay";
    const handle = startReaction("hi", () => { throw new Error("boom"); });
    assert.strictEqual(await handle.finish({ silent: false }), null);
    assert.strictEqual(await handle.finish({ silent: true }), null);
});

// ── run ───────────────────────────────────────────────────────────────────

let passed = 0;
const only = process.argv[2];
const chosen = tests.filter(([name]) => !only || name.includes(only));
try {
    for (const [name, fn] of chosen) {
        events.length = wire.length = logs.length = unexpected.length = 0;
        updates = [];
        telegram = () => undefined;
        picker = answer = () => { throw new Error("not scripted"); };
        const startedAt = Date.now();
        try {
            await fn();
            assert.deepStrictEqual(unexpected, [], "no unstubbed request, no uncaught error");
            passed++;
            print(`PASS  ${name} (${Date.now() - startedAt}ms)`);
        } catch (e) {
            print(`FAIL  ${name}\n      ${e.message}`);
        }
    }
} finally {
    server.close();
    await db.dropDatabase();
}
print(`\n${passed}/${chosen.length} passed`);
process.exit(passed === chosen.length ? 0 : 1);
