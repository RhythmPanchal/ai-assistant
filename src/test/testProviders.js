/**
 * Hand-run:  node src/test/testProviders.js
 * Offline — global fetch is stubbed, no API keys or DB needed.
 */
import assert from "node:assert";
import net from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { agentConfig } from "../config/agent.config.js";
import { estimateCost } from "../config/pricing.js";
import { GeminiProvider, FOREIGN_CALL_SIGNATURE } from "../agent/llm/GeminiProvider.js";
import { OpenAICompatibleProvider } from "../agent/llm/OpenAICompatibleProvider.js";
import { AnthropicProvider } from "../agent/llm/AnthropicProvider.js";
import { classifyQuotaError } from "../agent/llm/usageMeter.js";
import { ProviderManager, createProvider } from "../agent/llm/createProvider.js";
import { startTurn } from "../agent/llm/usageMeter.js";
import { anthropicEvents, streamResponse } from "./support/streams.js";

const realFetch = global.fetch;
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const fail = (status, text) => ({ ok: false, status, text: async () => text });

const MESSAGES = [
    { role: "system", content: "you are rasmalai" },
    { role: "user", content: "log 200 on auto" },
    { role: "assistant", content: null, toolCalls: [{ id: "c1", name: "createRecord", args: { amount: 200 } }] },
    { role: "tool_result", toolCallId: "c1", toolName: "createRecord", content: { success: true } },
    { role: "user", content: "thanks" },
];

const TOOLS = [{ name: "createRecord", description: "insert", parameters: { type: "object" } }];

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ── OpenAI-compatible wire format ──────────────────────────────────────────
test("formats tool_result as role:tool with tool_call_id", async () => {
    let sent;
    global.fetch = async (_url, opts) => {
        sent = JSON.parse(opts.body);
        return ok({ choices: [{ message: { content: "done" } }] });
    };
    const p = new OpenAICompatibleProvider({ name: "T", model: "m", baseURL: "https://x/v1" });
    await p.chat(MESSAGES, TOOLS);

    const toolMsg = sent.messages.find((m) => m.role === "tool");
    assert.strictEqual(toolMsg.tool_call_id, "c1");
    assert.strictEqual(toolMsg.content, JSON.stringify({ success: true }));

    const asst = sent.messages.find((m) => m.role === "assistant");
    assert.strictEqual(asst.tool_calls[0].function.arguments, JSON.stringify({ amount: 200 }));
    assert.strictEqual(sent.tools[0].function.name, "createRecord");
    assert.strictEqual(sent.tool_choice, "auto");
});

// A turn as runAgent sends it: system parts, the clock last, then history and the words.
const TURN = [
    { role: "system", content: "rules" },
    { role: "system", content: "clock" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "user", content: "what's due today?" },
];

test("OpenAI-style: one system message, and the user's words alone", async () => {
    let sent;
    global.fetch = async (_url, opts) => {
        sent = JSON.parse(opts.body);
        return ok({ choices: [{ message: { content: "done" } }], usage: { prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 } } });
    };
    const p = new OpenAICompatibleProvider({ name: "T", model: "m", baseURL: "https://x/v1" });
    const { usage } = await p.chat(TURN, TOOLS);
    assert.deepStrictEqual(sent.messages.map((m) => m.content), ["rules\n\nclock", "hi", "hello", "what's due today?"]);
    assert.deepStrictEqual([usage.input, usage.cached, usage.cacheWrite], [50, 30, 10]);
});

test("Gemini: one system text, and the user's words alone", () => {
    const g = new GeminiProvider({ apiKey: "test", model: "test-model" });
    const { systemInstruction, latest } = g._split(TURN);
    assert.strictEqual(systemInstruction, "rules\n\nclock");
    assert.deepStrictEqual(latest.parts, [{ text: "what's due today?" }]);
});

test("parses tool_calls back into ToolCall", async () => {
    global.fetch = async () =>
        ok({
            choices: [
                {
                    message: {
                        content: null,
                        tool_calls: [
                            { id: "abc", type: "function", function: { name: "createTask", arguments: '{"title":"gym"}' } },
                        ],
                    },
                },
            ],
        });
    const p = new OpenAICompatibleProvider({ name: "T", model: "m", baseURL: "https://x/v1" });
    const res = await p.chat(MESSAGES, TOOLS);
    assert.ok(res.hasToolCalls());
    assert.deepStrictEqual(res.toolCalls[0].args, { title: "gym" });
    assert.strictEqual(res.toolCalls[0].id, "abc");
});

test("surfaces HTTP status in the error message so 429s stay classifiable", async () => {
    global.fetch = async () => fail(429, "rate limit: requests per day");
    const p = new OpenAICompatibleProvider({ name: "T", model: "m", baseURL: "https://x/v1" });
    await assert.rejects(() => p.chat(MESSAGES, TOOLS), /429/);
});

// ── Gemini history split ───────────────────────────────────────────────────
test("splits system out and pops the newest turn for sendMessage", () => {
    const g = new GeminiProvider({ apiKey: "test", model: "test-model" });
    const { systemInstruction, history, latest } = g._split(MESSAGES);

    assert.strictEqual(systemInstruction, "you are rasmalai");
    assert.strictEqual(latest.parts[0].text, "thanks");
    assert.ok(!history.some((h) => h.parts?.[0]?.text === "thanks"), "newest turn must not also be in history");
    assert.strictEqual(history.find((h) => h.role === "model").parts[0].functionCall.name, "createRecord");
    assert.ok(history.some((h) => h.parts[0].functionResponse?.name === "createRecord"));
});

test("a replayed call keeps its own thought signature", () => {
    const g = new GeminiProvider({ apiKey: "test", model: "test-model" });
    const { history } = g._split([
        { role: "user", content: "spent 30" },
        { role: "assistant", content: null, toolCalls: [{ name: "createRecord", args: {}, id: "c1", meta: { thoughtSignature: "REAL-SIG" } }] },
        { role: "tool_result", toolCallId: "c1", toolName: "createRecord", content: { success: true } },
    ]);
    assert.strictEqual(history.find((h) => h.role === "model").parts[0].thoughtSignature, "REAL-SIG");
});

test("a call another provider made gets the placeholder, not nothing", () => {
    // Without it Gemini 3.x refuses the whole request, and one Cohere step after
    // a 503 locks the rest of the turn onto Cohere.
    const g = new GeminiProvider({ apiKey: "test", model: "test-model" });
    const { history } = g._split([
        { role: "user", content: "spent 30" },
        { role: "assistant", content: null, toolCalls: [{ name: "createRecord", args: {}, id: "cohere_1", meta: null }] },
        { role: "tool_result", toolCallId: "cohere_1", toolName: "createRecord", content: { success: true } },
    ]);
    assert.strictEqual(history.find((h) => h.role === "model").parts[0].thoughtSignature, FOREIGN_CALL_SIGNATURE);
    assert.strictEqual(FOREIGN_CALL_SIGNATURE, "skip_thought_signature_validator");
});

// ── Fallback policy ────────────────────────────────────────────────────────
// Swaps the `conversation` chain for a two-entry groq -> openrouter one, so
// the fallback policy can be driven with a stubbed fetch and no API keys.
function withChain(fn) {
    const savedTasks = agentConfig.llm.tasks;
    const savedRetry = agentConfig.llm.retry;
    agentConfig.llm.tasks = {
        ...savedTasks,
        conversation: {
            chain: [
                { provider: "groq", model: "groq/compound" },
                { provider: "openrouter", model: "openrouter/free" },
            ],
            maxSteps: 5,
        },
    };
    agentConfig.llm.retry = { maxAttempts: 3, backoffMs: 1 };
    return fn().finally(() => {
        agentConfig.llm.tasks = savedTasks;
        agentConfig.llm.retry = savedRetry;
    });
}

test("RPD on the primary skips retries and moves on immediately", () =>
    withChain(async () => {
        let groqCalls = 0;
        global.fetch = async (url) => {
            if (String(url).includes("groq")) {
                groqCalls++;
                return fail(429, JSON.stringify({ error: { message: "quota", quotaId: "RequestsPerDay" } }));
            }
            return ok({ choices: [{ message: { content: "from openrouter" } }] });
        };
        const res = await new ProviderManager({ groq: "k", openrouter: "k" }).chatWithFallback(MESSAGES, TOOLS);
        assert.strictEqual(res.text, "from openrouter");
        assert.strictEqual(groqCalls, 1, `daily exhaustion must not retry (got ${groqCalls} calls)`);
    }));

test("RPM on the primary does retry", () =>
    withChain(async () => {
        let groqCalls = 0;
        global.fetch = async (url) => {
            if (String(url).includes("groq")) {
                groqCalls++;
                if (groqCalls < 2) return fail(429, JSON.stringify({ error: { quotaId: "RequestsPerMinute" } }));
                return ok({ choices: [{ message: { content: "recovered" } }] });
            }
            return ok({ choices: [{ message: { content: "wrong provider" } }] });
        };
        const res = await new ProviderManager({ groq: "k" }).chatWithFallback(MESSAGES, TOOLS);
        assert.strictEqual(res.text, "recovered");
        assert.strictEqual(groqCalls, 2);
    }));

test("all providers failing reports every reason", () =>
    withChain(async () => {
        global.fetch = async () => fail(500, "boom");
        await assert.rejects(
            () => new ProviderManager({ groq: "k", openrouter: "k" }).chatWithFallback(MESSAGES, TOOLS),
            (e) =>
                /All models failed for task "conversation"/.test(e.message) &&
                // Names the exact model, not just the provider — with several
                // models per provider, "groq failed" would not say which.
                /groq\/compound/.test(e.message) &&
                /openrouter\/free/.test(e.message)
        );
    }));

// ── Anthropic wire format ──────────────────────────────────────────────────
//
// The real SDK, with its own fetch stubbed: it builds the request and reads the
// stream. What is pinned here is the translation: everything below is
// a 400 from the Messages API rather than a worse answer.

const ANTHROPIC_REPLY = {
    content: [{ type: "text", text: "done" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
};

/** `reply` is a complete message, or (signal) => Response. */
function anthropicClient(reply, seen = {}) {
    return new Anthropic({
        apiKey: "k", maxRetries: 0,
        fetch: async (_url, { body, signal }) => {
            seen.body = JSON.parse(body);
            return typeof reply === "function" ? reply(signal) : streamResponse(anthropicEvents(reply));
        },
    });
}

/** @returns {[AnthropicProvider, {body: object}]} */
function stubAnthropic(reply = ANTHROPIC_REPLY, options = {}) {
    const seen = {};
    return [new AnthropicProvider({ model: "claude-haiku-4-5", client: anthropicClient(reply, seen), ...options }), seen];
}

// Two calls in one assistant turn, each answered separately — the shape the
// agent loop actually produces for parallel tool use.
const PARALLEL = [
    { role: "system", content: "you are rasmalai" },
    { role: "user", content: "log 200 on auto and 50 on chai" },
    {
        role: "assistant",
        content: "On it.",
        toolCalls: [
            { id: "c1", name: "createRecord", args: { amount: 200 } },
            { id: "c2", name: "createRecord", args: { amount: 50 } },
        ],
    },
    { role: "tool_result", toolCallId: "c1", toolName: "createRecord", content: { success: true } },
    { role: "tool_result", toolCallId: "c2", toolName: "createRecord", content: { success: true } },
];

test("lifts the system prompt out of messages into a top-level parameter", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat(PARALLEL, TOOLS);
    assert.deepStrictEqual(seen.body.system, [{ type: "text", text: "you are rasmalai", cache_control: { type: "ephemeral" } }]);
    assert.ok(!seen.body.messages.some((m) => m.role === "system"), "system must not stay a message");
});

test("answers every tool call of a turn in ONE user message", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat(PARALLEL, TOOLS);

    // Split across two user messages the API rejects the request outright.
    const results = seen.body.messages.filter(
        (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result")
    );
    assert.strictEqual(results.length, 1, "both results belong to one turn");
    assert.deepStrictEqual(results[0].content.map((b) => b.tool_use_id), ["c1", "c2"]);
    assert.strictEqual(results[0].content[0].content, JSON.stringify({ success: true }));
});

test("never merges a tool result into a real user message", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat([...PARALLEL, { role: "user", content: "thanks" }], TOOLS);
    const last = seen.body.messages.at(-1);
    assert.deepStrictEqual(last.content.map((b) => b.text), ["thanks"], "a later user message stays its own turn");
});

test("sends assistant text and tool calls as one block list", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat(PARALLEL, TOOLS);
    const asst = seen.body.messages.find((m) => m.role === "assistant");
    assert.deepStrictEqual(asst.content.map((b) => b.type), ["text", "tool_use", "tool_use"]);
    assert.deepStrictEqual(asst.content[1], { type: "tool_use", id: "c1", name: "createRecord", input: { amount: 200 } });
});

test("opens on a user turn even when the history starts with a reply", async () => {
    const [p, seen] = stubAnthropic();
    // The stale-history fallback can hand over a day that begins mid-exchange.
    await p.chat([
        { role: "system", content: "s" },
        { role: "assistant", content: "earlier reply" },
        { role: "user", content: "hi" },
    ], TOOLS);
    assert.strictEqual(seen.body.messages[0].role, "user");
});

test("maps tool parameters onto input_schema, and always sends max_tokens", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat(PARALLEL, TOOLS);
    assert.strictEqual(seen.body.tools[0].name, "createRecord");
    assert.deepStrictEqual(seen.body.tools[0].input_schema, { type: "object" });
    assert.ok(!("parameters" in seen.body.tools[0]), "parameters is the OpenAI spelling");
    // Not optional on this API — a request without it is rejected.
    assert.ok(seen.body.max_tokens > 0);
});

test("leaves thinking out of the request unless it is asked for", async () => {
    const plain = { model: "claude-haiku-4-5", max_tokens: 8192, messages: [{ role: "user", content: "hi" }], stream: true };

    const [standard, sent] = stubAnthropic();
    await standard.chat([{ role: "user", content: "hi" }]);
    assert.deepStrictEqual(sent.body, plain);

    const [quick, asked] = stubAnthropic(ANTHROPIC_REPLY, { thinking: { type: "disabled" }, maxTokens: 16 });
    await quick.chat([{ role: "user", content: "hi" }]);
    assert.deepStrictEqual(asked.body, { ...plain, max_tokens: 16, thinking: { type: "disabled" } });
});

/** Where the cache marks are: "t0" a tool, "s0" a system block, "m2.1" the second block of the third message. */
const marks = ({ tools = [], system = [], messages }) => [
    ...tools.flatMap((t, i) => (t.cache_control ? [`t${i}`] : [])),
    ...system.flatMap((b, i) => (b.cache_control ? [`s${i}`] : [])),
    ...messages.flatMap((m, i) => (Array.isArray(m.content) ? m.content.flatMap((b, j) => (b.cache_control ? [`m${i}.${j}`] : [])) : [])),
];
const unmarked = (value) => JSON.parse(JSON.stringify(value, (k, v) => (k === "cache_control" ? undefined : v)));
const step = (i, calls = 1) => {
    const ids = Array.from({ length: calls }, (_, n) => `c${i}_${n}`);
    return [
        { role: "assistant", content: null, toolCalls: ids.map((id) => ({ id, name: "createRecord", args: {} })) },
        ...ids.map((toolCallId) => ({ role: "tool_result", toolCallId, toolName: "createRecord", content: { success: true } })),
    ];
};

test("an agent turn marks the tools, what comes before the clock, and the last message", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat(TURN, [...TOOLS, { name: "fetchRecord", description: "read" }]);
    assert.deepStrictEqual(marks(seen.body), ["t1", "s0", "m2.0"]);
    assert.strictEqual(seen.body.system.map((b) => b.text).join(""), "rules\n\nclock");
    assert.deepStrictEqual(seen.body.messages[2].content.map((b) => b.text), ["what's due today?"]);

    await p.chat([TURN[0], { role: "system", content: "routine" }, ...TURN.slice(1)], TOOLS);
    assert.deepStrictEqual(marks(seen.body), ["t0", "s0", "s1", "m2.0"]);
    assert.strictEqual(seen.body.system.map((b) => b.text).join(""), "rules\n\nroutine\n\nclock");
});

test("step 2 repeats step 1's request exactly, and marks its own end", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat(TURN, TOOLS);
    const first = unmarked(seen.body);
    await p.chat([...TURN, ...step(1, 2)], TOOLS);
    const second = unmarked(seen.body);
    assert.deepStrictEqual(second.messages.slice(0, first.messages.length), first.messages);
    assert.deepStrictEqual([second.system, second.tools], [first.system, first.tools]);
    assert.deepStrictEqual(marks(seen.body), ["t0", "s0", "m4.1"]);
});

test("never more than four marks, none on an empty block", async () => {
    const [p, seen] = stubAnthropic();
    const messages = [TURN[0], { role: "system", content: "routine\n\nskill" }, { role: "system", content: "" }, ...TURN.slice(1)];
    for (let i = 0; i < 20; i++) {
        messages.push(...step(i, 1 + (i % 4)));
        await p.chat(messages, TOOLS);
        assert.strictEqual(marks(seen.body).length, 4, `step ${i}`);
        for (const b of [...seen.body.system, ...seen.body.messages.flatMap((m) => m.content)]) {
            if (b.cache_control) assert.ok(b.text ?? b.content ?? b.name);
        }
    }
});

test("without tools only the instruction is marked", async () => {
    const [p, seen] = stubAnthropic();
    await p.chat([{ role: "system", content: "summarise" }, { role: "user", content: "the day" }]);
    assert.deepStrictEqual(marks(seen.body), ["s0"]);
    assert.deepStrictEqual(seen.body.messages, [{ role: "user", content: "the day" }]);
});

test("createProvider hands its options to the Anthropic provider", async () => {
    const seen = {};
    const p = createProvider("anthropic", "k", "claude-haiku-5-5", { client: anthropicClient(ANTHROPIC_REPLY, seen), thinking: { type: "disabled" } });
    await p.chat([{ role: "user", content: "hi" }]);
    assert.strictEqual(seen.body.model, "claude-haiku-5-5");
    assert.deepStrictEqual(seen.body.thinking, { type: "disabled" });
});

test("counts cached tokens inside input, not beside it", async () => {
    const [p] = stubAnthropic();
    const res = await p.chat(PARALLEL, TOOLS);
    // input_tokens excludes both cache figures here, unlike every other
    // provider, so they are added back to keep `cached` a subset of `input`.
    assert.strictEqual(res.usage.input, 125);
    assert.strictEqual(res.usage.cached, 20);
    assert.strictEqual(res.usage.cacheWrite, 5);
    assert.strictEqual(res.usage.output, 10);
    assert.ok(res.usage.cached <= res.usage.input);
});

test("parses tool_use blocks, keeping the id the next turn has to echo", async () => {
    const [p] = stubAnthropic({
        content: [
            { type: "text", text: "looking" },
            { type: "tool_use", id: "toolu_9", name: "fetchRecord", input: { collection: "taskCalendar" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 5, output_tokens: 2 },
    });
    const res = await p.chat(PARALLEL, TOOLS);
    assert.strictEqual(res.hasToolCalls(), true);
    assert.deepStrictEqual(
        [res.toolCalls[0].name, res.toolCalls[0].id, res.toolCalls[0].args],
        ["fetchRecord", "toolu_9", { collection: "taskCalendar" }]
    );
    assert.strictEqual(res.text, "looking");
});

test("keeps the HTTP status in the error so a 429 stays classifiable", async () => {
    const [p] = stubAnthropic(() => new Response(
        JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "rate limited" } }), { status: 429 }
    ));
    await assert.rejects(() => p.chat(PARALLEL, TOOLS), (e) => {
        // ProviderManager reads this to tell a burst from an exhausted day.
        assert.strictEqual(classifyQuotaError(e).is429, true);
        assert.strictEqual(e.details.errorCode, "429");
        return /429/.test(e.message);
    });
});

test("a refusal fails the entry instead of returning an empty reply", async () => {
    const [p] = stubAnthropic({
        content: [],
        stop_reason: "refusal",
        stop_details: { type: "refusal", category: "cyber" },
        usage: { input_tokens: 5, output_tokens: 0 },
    });
    // Returning it would send the user a blank message; throwing moves the
    // chain to the next model.
    await assert.rejects(() => p.chat(PARALLEL, TOOLS), (e) => /refusal \(cyber\)/.test(e.message) && e.details.errorCode === "refusal");
});

// ── streaming ──────────────────────────────────────────────────────────────

const TWO_CALLS = {
    content: [
        { type: "thinking", thinking: "", signature: "" },
        { type: "text", text: "On it." },
        { type: "tool_use", id: "t1", name: "createRecord", input: { item: "auto", amount: 200 } },
        { type: "tool_use", id: "t2", name: "createRecord", input: {} },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 300, output_tokens_details: { thinking_tokens: 200 }, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
};

test("Anthropic: a streamed answer comes out whole, with what the request was", async () => {
    const [p] = stubAnthropic(TWO_CALLS);
    const res = await p.chat(PARALLEL, TOOLS);
    assert.strictEqual(res.text, "On it.");
    assert.deepStrictEqual(res.toolCalls.map((t) => [t.id, t.name, t.args]), [["t1", "createRecord", { item: "auto", amount: 200 }], ["t2", "createRecord", {}]]);
    assert.deepStrictEqual([res.usage.input, res.usage.cached, res.usage.cacheWrite, res.usage.output, res.usage.reasoning], [125, 20, 5, 300, 200]);
    const { ttftMs, firstOutputMs, ...rest } = res.details;
    assert.ok(Number.isInteger(ttftMs) && Number.isInteger(firstOutputMs));
    assert.deepStrictEqual(rest, { stopReason: "tool_use", errorCode: null, requestId: "req_1", servedModel: "claude-haiku-5-5" });
});

test("Anthropic: thinking is timed apart from the first output", async () => {
    const near = (got, want) => assert.ok(Math.abs(got - want) < 50, `${got}ms is not near ${want}ms`);
    const paced = (content) => () => {
        const events = anthropicEvents({ content });
        const at = (test) => events.findIndex(test);
        events.splice(at((e) => e.type === "content_block_start"), 0, 100);
        if (content.length > 1) events.splice(at((e) => e.delta?.type === "text_delta"), 0, 300);
        return streamResponse(events);
    };
    const text = { type: "text", text: "done" };
    const [thinks] = stubAnthropic(paced([{ type: "thinking", thinking: "", signature: "" }, text]));
    const { details } = await thinks.chat(PARALLEL, TOOLS);
    near(details.ttftMs, 100);
    near(details.firstOutputMs, 400);

    const [plain] = stubAnthropic(paced([text]));
    const quick = (await plain.chat(PARALLEL, TOOLS)).details;
    assert.strictEqual(quick.ttftMs, quick.firstOutputMs);
});

const overloaded = { type: "error", error: { type: "overloaded_error", message: "busy" } };
const upToFirstCall = anthropicEvents(TWO_CALLS).slice(0, 12);

test("Anthropic: a stream that breaks off is a failure, never half an answer", async () => {
    const cases = [
        ["cut", "stream_cut", () => streamResponse(upToFirstCall, { end: "cut" })],
        ["closed early", "stream_cut", () => streamResponse(upToFirstCall)],
        ["an error event", "overloaded_error", () => streamResponse([...upToFirstCall, overloaded])],
        ["a stall", "timeout", (signal) => streamResponse(upToFirstCall, { signal, end: "hang" })],
    ];
    for (const [name, code, reply] of cases) {
        const [p] = stubAnthropic(reply, { timeoutMs: 150 });
        await assert.rejects(() => p.chat(PARALLEL, TOOLS), (e) => {
            assert.strictEqual(e.details.errorCode, code, name);
            assert.strictEqual(e.details.requestId, "req_1", name);
            return true;
        }, name);
    }
});

test("the limit holds and a lost connection is named, before any response, on every provider", async () => {
    const timeoutMs = 200;
    for (const [code, onSocket] of [["timeout", () => {}], ["connection", (s) => s.destroy()]]) {
        const sockets = [];
        const server = net.createServer((s) => { sockets.push(s.on("error", () => {})); onSocket(s); });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        const baseURL = `http://127.0.0.1:${server.address().port}`;
        global.fetch = (url, init) => realFetch(String(url).replace("https://generativelanguage.googleapis.com", baseURL), init);

        for (const p of [
            new AnthropicProvider({ model: "m", timeoutMs, client: new Anthropic({ apiKey: "k", baseURL, maxRetries: 0 }) }),
            new GeminiProvider({ model: "m", apiKey: "k", timeoutMs }),
            new OpenAICompatibleProvider({ name: "T", model: "m", baseURL, timeoutMs }),
        ]) {
            const startedAt = performance.now();
            await assert.rejects(() => p.chat(TURN, TOOLS), (e) => { assert.strictEqual(e.details.errorCode, code, `${p.name}: ${e.message}`); return true; });
            assert.ok(performance.now() - startedAt < 1500, `${p.name} ended late`);
        }
        sockets.forEach((s) => s.destroy());
        server.close();
    }
});

test("Anthropic: cut off in a tool call fails; cut off in text is still sent", async () => {
    const [inCall] = stubAnthropic({ ...TWO_CALLS, stop_reason: "max_tokens" });
    await assert.rejects(() => inCall.chat(PARALLEL, TOOLS), (e) => e.details.errorCode === "cut_off_tool_call" && e.details.stopReason === "max_tokens");

    const [inText] = stubAnthropic({ content: [{ type: "text", text: "half a sen" }], stop_reason: "max_tokens", usage: {} });
    const res = await inText.chat(PARALLEL, TOOLS);
    assert.strictEqual(res.text, "half a sen");
    assert.strictEqual(res.details.stopReason, "max_tokens");
});

const geminiChunk = (parts, extra = {}, usageMetadata) => ({
    candidates: [{ content: { role: "model", parts }, ...extra }], modelVersion: "gemini-x", responseId: "r1", ...(usageMetadata && { usageMetadata }),
});
/** One Gemini answer from a stubbed stream. */
function gemini(events, { end, timeoutMs, tools = TOOLS } = {}) {
    global.fetch = async (_url, { signal }) => streamResponse(events, { signal, end });
    return new GeminiProvider({ apiKey: "test", model: "test-model", timeoutMs }).chat(TURN, tools);
}

test("Gemini: chunks join into one answer, signatures and usage included", async () => {
    const call = (name, thoughtSignature) => ({ functionCall: { name, args: { amount: 20 } }, ...(thoughtSignature && { thoughtSignature }) });
    const res = await gemini([
        geminiChunk([call("createRecord", "SIG")], {}, { promptTokenCount: 50, cachedContentTokenCount: 30 }),
        geminiChunk([call("createTask")], { finishReason: "STOP" }, { promptTokenCount: 50, candidatesTokenCount: 7, thoughtsTokenCount: 3 }),
    ]);
    assert.deepStrictEqual(res.toolCalls.map((t) => [t.name, t.args, t.meta]), [["createRecord", { amount: 20 }, { thoughtSignature: "SIG" }], ["createTask", { amount: 20 }, null]]);
    assert.deepStrictEqual([res.usage.input, res.usage.cached, res.usage.output, res.usage.reasoning], [50, 30, 10, 3]);
    assert.strictEqual(res.details.ttftMs, null, "the thinking was hidden, so when it began is unknown");
    assert.ok(Number.isInteger(res.details.firstOutputMs));
    assert.deepStrictEqual([res.details.stopReason, res.details.requestId, res.details.servedModel], ["STOP", "r1", "gemini-x"]);

    const text = await gemini([geminiChunk([{ text: "hmm", thought: true }, { text: "Hel" }]), geminiChunk([{ text: "lo" }], { finishReason: "STOP" })]);
    assert.strictEqual(text.text, "Hello");
    assert.ok(Number.isInteger(text.details.ttftMs));
});

test("after a Gemini step, Claude gets the tools and the call as they were", async () => {
    const shared = [{ name: "createRecord", description: "insert", parameters: { type: "object", properties: { amount: { type: "number" } } } }];
    const before = structuredClone(shared);
    const [claude, seen] = stubAnthropic();
    await claude.chat(PARALLEL, shared);
    const { tools } = seen.body;

    const step = await gemini([geminiChunk([{ functionCall: { id: "call_68", name: "createRecord", args: { amount: 20 } } }], { finishReason: "STOP" })], { tools: shared });
    assert.deepStrictEqual(shared, before, "the shared list is not rewritten");

    await claude.chat([...TURN, { role: "assistant", content: step.text, toolCalls: step.toolCalls }, { role: "tool_result", toolCallId: "call_68", toolName: "createRecord", content: "ok" }], shared);
    assert.deepStrictEqual(seen.body.tools, tools);
    const [call, result] = seen.body.messages.slice(-2).map((m) => m.content[0]);
    assert.deepStrictEqual([call.id, call.input, result.tool_use_id], ["call_68", { amount: 20 }, "call_68"]);
});

test("Gemini: a stream that breaks off is a failure, a blocked prompt is an empty answer", async () => {
    const half = [geminiChunk([{ functionCall: { name: "createRecord", args: {} } }])];
    const code = (c) => (e) => e.details.errorCode === c;
    await assert.rejects(gemini(half), code("stream_cut"));
    await assert.rejects(gemini(half, { end: "cut" }), code("stream_cut"));
    await assert.rejects(gemini([...half, { error: { code: 503, status: "UNAVAILABLE", message: "busy" } }]), (e) => Boolean(e.details.errorCode));
    await assert.rejects(gemini(half, { end: "hang", timeoutMs: 150 }), code("timeout"));
    assert.strictEqual((await gemini([{ promptFeedback: { blockReason: "SAFETY" } }])).text, null);
});

test("OpenAI-style: no stream, both times unknown, the rest kept", async () => {
    let sent;
    global.fetch = async (_url, opts) => {
        sent = JSON.parse(opts.body);
        return ok({ id: "gen-1", model: "served", choices: [{ finish_reason: "stop", message: { content: "done" } }] });
    };
    const p = new OpenAICompatibleProvider({ name: "T", model: "m", baseURL: "https://x/v1" });
    const { details } = await p.chat(TURN, TOOLS);
    assert.ok(!("stream" in sent));
    assert.deepStrictEqual(details, { ttftMs: null, firstOutputMs: null, stopReason: "stop", errorCode: null, requestId: "gen-1", servedModel: "served" });
});

test("a failed stream moves the turn to the next model, and both attempts say what happened", () =>
    withChain(async () => {
        agentConfig.llm.tasks.conversation.chain[0] = { provider: "gemini", model: "g" };
        global.fetch = async (url) => String(url).includes("openrouter")
            ? ok({ id: "gen-1", choices: [{ message: { content: "from openrouter" } }] })
            : streamResponse([geminiChunk([{ text: "half" }])]);
        const meter = startTurn(1);
        const res = await new ProviderManager({ gemini: "k", openrouter: "k" }).chatWithFallback(TURN, TOOLS, { onResult: (i) => meter.recordResult(i) });
        assert.strictEqual(res.text, "from openrouter");
        assert.deepStrictEqual(meter.summary().attempts.map((a) => [a.ok, a.errorCode, a.requestId]), [[false, "stream_cut", "r1"], [true, null, "gen-1"]]);
    }));

test("a tool call cut off at the limit is paid for, whoever answers next", () =>
    withChain(async () => {
        agentConfig.llm.tasks.conversation.chain = [{ provider: "anthropic", model: "claude-haiku-5-5" }, { provider: "groq", model: "openai/gpt-oss-120b" }];
        const cutOff = { ...TWO_CALLS, stop_reason: "max_tokens", usage: { input_tokens: 1000, output_tokens: 8192 } };
        global.fetch = async (url) => String(url).includes("groq")
            ? ok({ choices: [{ message: { content: "from groq" } }], usage: { prompt_tokens: 50, completion_tokens: 5 } })
            : streamResponse(anthropicEvents(cutOff));
        const meter = startTurn(1);
        await new ProviderManager({ anthropic: "k", groq: "k" }).chatWithFallback(TURN, TOOLS, { onResult: (i) => meter.recordResult(i) });

        const { attempts: [failed, answered], tokens, cost, models } = meter.summary();
        const { listUsd } = estimateCost("anthropic", "claude-haiku-5-5", { input: 1000, output: 8192 });
        assert.deepStrictEqual([failed.ok, failed.errorCode, failed.input, failed.output, failed.listUsd], [false, "cut_off_tool_call", 1000, 8192, listUsd]);
        assert.deepStrictEqual([tokens.input, tokens.output], [1050, 8197]);
        assert.ok(listUsd > 0 && answered.listUsd > 0);
        assert.strictEqual(cost.listUsd, listUsd + answered.listUsd);
        assert.strictEqual(cost.priced, true);
        assert.deepStrictEqual(models, ["groq:openai/gpt-oss-120b"]);
    }));

test("a missing key fails the entry, not the whole turn", () => {
    assert.throws(() => new AnthropicProvider({ model: "claude-haiku-4-5" }), /CLAUDE_API_KEY/);
    assert.throws(() => new AnthropicProvider({ client: {} }), /requires a model id/);
});

// ── runner ─────────────────────────────────────────────────────────────────
let pass = 0;
for (const [name, fn] of tests) {
    try {
        await fn();
        console.log(`PASS  ${name}`);
        pass++;
    } catch (e) {
        console.log(`FAIL  ${name}\n      ${e.message}`);
    }
}
global.fetch = realFetch;
console.log(`\n${pass}/${tests.length} passed`);
process.exit(pass === tests.length ? 0 : 1);
