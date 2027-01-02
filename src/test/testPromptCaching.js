/**
 * Hand-run:  node src/test/testPromptCaching.js
 *
 * Whole turns through runAgent and the real Anthropic SDK, with only the network
 * stubbed. The stub keeps a cache the way the API documents it: an entry is
 * written at each cache_control mark, and a mark reads the longest entry at most
 * 20 blocks behind it. So what is checked is what would really be read back, not
 * where the marks are.
 *
 * Runs in Rasmalai-eval under throwaway user ids and deletes what it made.
 */
import { atTime } from "../eval/clock.js";
import "dotenv/config";
import assert from "node:assert";
import { anthropicEvents, streamResponse } from "./support/streams.js";

process.env.MONGODB_DB_NAME = "Rasmalai-eval";
process.env.CLAUDE_API_KEY = "test";
process.env.GEMINI_API_KEY = "test";

const { runAgent } = await import("../agent/agent.js");
const { default: toolRegistry } = await import("../agent/tools/definitions/index.js");
const { ToolResult } = await import("../agent/tools/BaseTool.js");
const { summarizeDay } = await import("../agent/summarize/summarizeDay.js");
const { reviewDay } = await import("../agent/summarize/reviewDay.js");
const { critiqueDay } = await import("../agent/critique/critiqueDay.js");
const { pickReaction } = await import("../agent/reaction.js");
const { openFlow } = await import("../scheduler/flows/activeFlowsRepo.js");
const { runWithUserContext } = await import("../identity/userContext.js");
const { getDB } = await import("../tools/mongo/mongoClient.js");

const [ASHA, VIKRAM, STRANGER] = [900042, 900043, 900044];
const USERS = [ASHA, VIKRAM, STRANGER];
const db = await getDB();
if (db.databaseName !== "Rasmalai-eval") throw new Error(`refusing to write to ${db.databaseName}`);

const cleanup = () => Promise.all(["users", "chatHistory", "llmUsage", "activeFlows", "chatSummary"]
    .map(c => db.collection(c).deleteMany({ userId: { $in: USERS } })));
const person = (userId, name, about) => ({
    userId, name, timezone: "Asia/Kolkata", currency: "INR", status: "active", createdAt: new Date(),
    preferences: { dayStartHour: 4, llmTrace: false }, notes: { about: { text: about }, lastNudgedAt: new Date() },
});

// ── the stubbed network ───────────────────────────────────────────────────
const LOOKBACK = 20;
let entries;
let requests;
let answers;
const sizeOf = (blocks) => blocks.reduce((n, b) => n + b.length, 0);

/** The request as the ordered blocks a cache sees, and which of them are marked. */
function blocksOf({ tools = [], system = [], messages }) {
    const raw = [
        ...tools.map(t => ["tool", t]),
        ...system.map(b => ["system", b]),
        ...messages.flatMap(m => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).map(b => [m.role, b])),
    ];
    return {
        blocks: raw.map(([role, { cache_control: _, ...b }]) => `${role}:${JSON.stringify(b)}`),
        marked: raw.flatMap(([, b], i) => (b.cache_control ? [i] : [])),
    };
}

function cacheRequest(body) {
    const { blocks, marked } = blocksOf(body);
    const key = (i) => blocks.slice(0, i + 1).join("\u0000");
    const hits = marked.flatMap(m => Array.from({ length: LOOKBACK }, (_, k) => m - k).filter(i => i >= 0 && entries.has(key(i))));
    const readTo = Math.max(-1, ...hits);
    marked.forEach(i => entries.add(key(i)));
    return { body, blocks, marked, readBlocks: readTo + 1, read: sizeOf(blocks.slice(0, readTo + 1)), total: sizeOf(blocks) };
}

globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    const body = JSON.parse(init.body);
    if (!url.includes("anthropic")) {
        requests.push({ gemini: body });
        return streamResponse([{ candidates: [{ content: { role: "model", parts: [{ text: "from gemini" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10 } }]);
    }
    const seen = cacheRequest(body);
    requests.push(seen);
    const answer = answers.shift() ?? say("ok");
    if (typeof answer === "function") return answer();
    const usage = { input_tokens: 7, cache_read_input_tokens: seen.read, cache_creation_input_tokens: 11, output_tokens: 5 };
    return streamResponse(anthropicEvents({ ...answer, usage }));
};

const say = (text) => ({ content: [{ type: "text", text }] });
const call = (...calls) => ({
    content: calls.map(([name, input = {}], i) => ({ type: "tool_use", id: `toolu_${name}_${i}`, name, input })), stop_reason: "tool_use",
});
const spent = ["fetchRecord", { collection: "expenseRegister", filters: {} }];

const realExecute = toolRegistry.execute;
let ran;
const turn = (userId, text, script = [say("ok")]) => {
    answers = [...script];
    return runWithUserContext({ userId, channel: "test" }, () => runAgent(userId, text, "telegram"));
};
const lastTurn = (userId) => db.collection("chatHistory").find({ userId }).sort({ createdAt: -1 }).limit(1).next();
const systemOf = (r) => r.body.system.map(b => b.text);

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("a step reads all of the step before it, and the next turn reads everything before the clock", async () => {
    await atTime("2026-12-02T16:10:00+05:30", () => turn(ASHA, "what did i spend", [call(spent, spent), say("₹30")]));
    await atTime("2026-12-02T16:12:00+05:30", () => turn(ASHA, "and yesterday?", [call(spent), say("₹40")]));
    await atTime("2026-12-02T16:14:00+05:30", () => turn(ASHA, "thanks"));
    const [a1, a2, b1, b2, c1] = requests;

    assert.strictEqual(a1.read, 0);
    assert.strictEqual(a2.readBlocks, a1.blocks.length, "step 2 reads the whole of step 1");
    assert.strictEqual(b1.readBlocks, b1.body.tools.length + 1, "turn 2 reads the tools, the rules and the profile");
    assert.strictEqual(b2.readBlocks, b1.blocks.length);
    assert.strictEqual(c1.readBlocks, b1.readBlocks, "history comes after the clock, so it is never read by the next turn");
    assert.deepStrictEqual([a1, a2, b1, b2, c1].map(r => r.marked.length), [3, 3, 3, 3, 3]);
});

test("another person reads the tools, and nothing about anybody else", async () => {
    await turn(ASHA, "hi");
    await turn(VIKRAM, "hi");
    const [a, v] = requests;
    assert.strictEqual(v.readBlocks, v.body.tools.length);
    assert.deepStrictEqual(a.body.tools, v.body.tools);
    assert.ok(systemOf(a)[0].includes("Asha paints") && systemOf(v)[0].includes("Vikram rows"));
    assert.ok(!JSON.stringify(v.body).includes("Asha"));
});

test("somebody with no profile and no history still gets an answer and the shared tools", async () => {
    await turn(ASHA, "hi");
    const { text } = await turn(STRANGER, "hi");
    assert.strictEqual(text, "ok");
    assert.strictEqual(requests[1].readBlocks, requests[1].body.tools.length);
});

test("all through their day, midnight included, everything before the clock stays", async () => {
    await atTime("2026-12-02T16:23:00+05:30", () => turn(ASHA, "late snack"));
    await atTime("2026-12-03T00:01:00+05:30", () => turn(ASHA, "hm"));
    await atTime("2026-12-03T00:30:00+05:30", () => turn(ASHA, "log it for today"));
    await atTime("2026-12-03T03:59:00+05:30", () => turn(ASHA, "still up"));
    const [before, , after] = requests;
    const stable = before.body.tools.length + 1;
    for (const r of requests.slice(1)) {
        assert.deepStrictEqual(r.blocks.slice(0, stable), before.blocks.slice(0, stable));
        assert.strictEqual(r.readBlocks, stable);
    }
    const clock = systemOf(after).at(-1);
    assert.match(clock, /^\n\n=+\nRIGHT NOW\n=+\nTheir day: 2026-12-02/);
    assert.match(clock, /Clock: +2026-12-03 00:3/);
    assert.deepStrictEqual(after.body.messages.at(-1).content.map(b => b.text), ["log it for today"]);
});

test("a routine's instructions are read back when its live data has changed", async () => {
    await turn(ASHA, "hi");
    await openFlow({ userId: ASHA, flowType: "goodNight", ttlMinutes: 60 });
    await turn(ASHA, "had dal for dinner", [call(spent), say("noted")]);
    await db.collection("activeFlows").updateOne({ userId: ASHA }, { $set: { scratchpad: { unrelatedReplies: 1 } } });
    await turn(ASHA, "and a walk");
    const [, night, , next] = requests;
    assert.strictEqual(night.body.system.length, 3);
    assert.match(systemOf(night)[1], /^\n\n=+\nACTIVE ROUTINE/);
    assert.match(systemOf(night)[2], /^\n\n=+\nRIGHT NOW\n[^]*FLOW STATE/);
    assert.strictEqual(night.readBlocks, night.body.tools.length + 1);
    assert.deepStrictEqual(next.body.system.slice(0, 2), night.body.system.slice(0, 2));
    assert.match(systemOf(next)[2], /unrelatedReplies so far: 1/);
    assert.strictEqual(next.readBlocks, next.body.tools.length + 2);
    assert.deepStrictEqual(next.marked.slice(0, 3), [-1, 0, 1].map(i => next.body.tools.length + i));
    assert.ok(requests.every(r => r.marked.length <= 4));
});

test("the first message of a day names the old day after the rules, which are still read", async () => {
    await atTime("2026-12-01T20:00:00+05:30", () => turn(ASHA, "buy milk"));
    await atTime("2026-12-02T10:00:00+05:30", () => turn(ASHA, "morning"));
    const system = systemOf(requests[1]);
    assert.strictEqual(system.length, 3);
    assert.match(system[1], /IS OLD — from 2026-12-01/);
    assert.strictEqual(requests[1].readBlocks, requests[1].body.tools.length + 1);
});

test("a skill loaded mid-turn is usable in the same reply, and later steps read it back", async () => {
    await turn(ASHA, "change my morning time", [call(["loadSkill", { skill: "userContextEnrichment" }]), call(spent), say("done")]);
    const [one, two, three] = requests;
    assert.ok(two.body.tools.length > one.body.tools.length);
    assert.strictEqual(systemOf(two)[0], systemOf(one)[0]);
    assert.ok(systemOf(two)[1].startsWith(systemOf(one)[1]) && systemOf(two)[1].length > systemOf(one)[1].length);
    assert.strictEqual(three.readBlocks, two.blocks.length);
});

test("twenty steps of parallel calls add no marks, each step reading the last", async () => {
    await turn(ASHA, "hi");
    requests = [];
    await turn(ASHA, "do a lot", Array.from({ length: 20 }, (_, i) => call(...Array.from({ length: 1 + (i % 4) }, (_, n) => ["fetchRecord", { collection: "expenseRegister", filters: { i, n } }]))));
    assert.strictEqual(requests.length, 20);
    requests.forEach((r, i) => {
        assert.strictEqual(r.marked.length, 3);
        if (i) assert.strictEqual(r.readBlocks, requests[i - 1].blocks.length, `step ${i + 1}`);
    });
});

test("only the person's words are saved, with what was read and written", async () => {
    await turn(ASHA, "what did i spend", [call(spent), say("₹30")]);
    const doc = await lastTurn(ASHA);
    assert.ok(!JSON.stringify(doc.messages).includes("RIGHT NOW"));
    assert.strictEqual(doc.messages[0].content, "what did i spend");
    const { tokens, attempts, cost } = doc.llmConversationMetadata;
    assert.strictEqual(tokens.cached, requests[1].read);
    assert.strictEqual(tokens.cacheWrite, 22);
    assert.deepStrictEqual(attempts.map(a => a.cacheWrite), [11, 11]);
    assert.strictEqual(cost.cachePriced, true);
    const day = await db.collection("llmUsage").findOne({ userId: ASHA });
    assert.deepStrictEqual([day.tokensCached, day.tokensCacheWrite], [tokens.cached, 22]);
});

test("when Claude breaks off inside a write, nothing runs and Gemini gets the same prompt and clock", async () => {
    const half = anthropicEvents(call(["createRecord", { collection: "expenseRegister", data: { name: "auto", amount: 200 } }])).slice(0, 3);
    const { text } = await turn(ASHA, "auto 200", [() => streamResponse(half, { end: "cut" })]);
    assert.strictEqual(text, "from gemini");
    assert.deepStrictEqual(ran, []);
    const [claude, { gemini }] = requests;
    assert.strictEqual(gemini.systemInstruction.parts.map(p => p.text).join(""), systemOf(claude).join(""));
    assert.deepStrictEqual(gemini.contents.at(-1).parts, [{ text: "auto 200" }]);
    const { attempts } = (await lastTurn(ASHA)).llmConversationMetadata;
    assert.deepStrictEqual(attempts.map(a => [a.provider, a.ok, a.errorCode]), [["anthropic", false, "stream_cut"], ["gemini", true, null]]);
});

test("the summary, the review, the critique and the emoji picker mark their instruction and nothing else", async () => {
    const day = { userId: ASHA, logDate: "2026-12-01", transcript: "USER: hi" };
    answers = [say('{"headline":"A quiet day, mostly at home with a book."}'), say("{}"), say('{"findings":[]}'), say("heart")];
    await summarizeDay(day);
    await reviewDay(day);
    await critiqueDay(day);
    await pickReaction("i got the job!");
    assert.strictEqual(requests.length, 4);
    for (const { body, marked } of requests) {
        assert.strictEqual(body.system.length, 1);
        assert.deepStrictEqual(marked, [0]);
        assert.strictEqual(typeof body.messages[0].content, "string");
    }
});

let passed = 0;
const failures = [];
const { log, warn } = console;
try {
    for (const [name, fn] of tests) {
        await cleanup();
        await db.collection("users").insertMany([person(ASHA, "Asha", "Asha paints."), person(VIKRAM, "Vikram", "Vikram rows.")]);
        entries = new Set();
        requests = [];
        ran = [];
        toolRegistry.execute = async (tool, args) => {
            if (tool === "loadSkill") return realExecute.call(toolRegistry, tool, args);
            ran.push(tool);
            return new ToolResult(true, "Fetched 0 records", []);
        };
        console.log = console.warn = () => {};
        try {
            await fn();
            passed++;
            log(`  ok  ${name}`);
        } catch (err) {
            failures.push(name);
            log(`FAIL  ${name}\n      ${err.message}`);
        } finally {
            console.log = log;
            console.warn = warn;
        }
    }
} finally {
    await cleanup();
}
log(`\n${passed}/${tests.length} passed`);
process.exit(failures.length ? 1 : 0);
