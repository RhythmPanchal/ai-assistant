import Anthropic from "@anthropic-ai/sdk";
import { BaseLLMProvider, LLMResponse, ToolCall, makeUsage, startTimer } from "./BaseLLMProvider.js";

const DEFAULT_TIMEOUT_MS = 60000;

// Required by the Messages API — there is no "unset". Big enough for a wrap-up
// reply, small enough that a runaway generation cannot hold the turn open.
const DEFAULT_MAX_TOKENS = 8192;

// Marks a block as the end of a cached prefix, kept 5 minutes from its last
// read. The API takes at most four marks per request.
const CACHE = { type: "ephemeral" };

/**
 * Claude, through the official SDK.
 *
 * Its own class rather than another OpenAICompatibleProvider entry: the
 * Messages API disagrees with the OpenAI format in three ways, each of which
 * is a 400 rather than a degradation.
 *   - the system prompt is a top-level parameter, not a message
 *   - tool results are `tool_result` blocks inside a USER message, and every
 *     tool_use in the preceding assistant turn must be answered in ONE of them
 *   - assistant content is a block list, so text and tool calls travel together
 */
export class AnthropicProvider extends BaseLLMProvider {
    /**
     * @param {Object} [thinking] sent as is; left out, the model's default applies.
     * @param {Object} [client]   stand-in for the SDK, for tests.
     */
    constructor({ model, apiKey, timeoutMs, maxTokens, thinking, client } = {}) {
        super();
        if (!model) throw new Error("AnthropicProvider requires a model id");
        // Thrown here rather than at the first request, so ProviderManager
        // records a missing key as this entry failing and moves to the next.
        if (!client && !apiKey) throw new Error("[Anthropic] no API key — set CLAUDE_API_KEY");

        this._name = "Anthropic";
        this._model = model;
        this._maxTokens = maxTokens || DEFAULT_MAX_TOKENS;
        this._thinking = thinking;
        this._timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;

        // maxRetries 0 because ProviderManager owns retry and backoff. Left at
        // the SDK default of 2 the two layers multiply: 3 attempts become 9.
        this._client = client ?? new Anthropic({
            apiKey,
            timeout: this._timeoutMs,
            maxRetries: 0,
        });
    }

    async listModels() {
        const out = [];
        for await (const m of this._client.models.list()) out.push(m.id);
        return out.sort();
    }

    /**
     * Neutral messages -> { system, messages } in the Messages API shape.
     * `system` is a list of text blocks. `asBlocks` also puts user text in a
     * block.
     *
     * Exported through the instance for testing; the merging of consecutive
     * tool results is the part worth pinning.
     */
    _split(messages, asBlocks = false) {
        const system = [];
        const out = [];

        for (const msg of messages) {
            if (msg.role === "system") {
                if (msg.content) system.push(msg.content);
                continue;
            }

            if (msg.role === "tool_result") {
                const block = {
                    type: "tool_result",
                    tool_use_id: msg.toolCallId,
                    content: asText(msg.content),
                };
                // The agent pushes one tool_result per call; Anthropic wants
                // them in a single user turn. Appended to the previous one when
                // that turn holds nothing but tool results, so a real user
                // message is never written into.
                const last = out[out.length - 1];
                const mergeable =
                    last?.role === "user" &&
                    Array.isArray(last.content) &&
                    last.content.every((b) => b.type === "tool_result");

                if (mergeable) last.content.push(block);
                else out.push({ role: "user", content: [block] });
                continue;
            }

            if (msg.role === "assistant") {
                const blocks = [];
                if (msg.content) blocks.push(textBlock(msg.content));
                for (const tc of msg.toolCalls ?? []) {
                    blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args ?? {} });
                }
                // An assistant turn with no blocks at all is rejected.
                if (blocks.length) out.push({ role: "assistant", content: blocks });
                continue;
            }

            if (!msg.content) continue;
            out.push({ role: "user", content: asBlocks ? [textBlock(msg.content)] : String(msg.content) });
        }

        // The conversation has to open on a user turn. The history fallback can
        // hand us one that opens on an assistant reply.
        while (out.length && out[0].role !== "user") out.shift();

        return { system: textBlocks(system), messages: out };
    }

    _request(messages, tools) {
        const withTools = Boolean(tools?.length);
        const { system, messages: history } = this._split(messages, withTools);
        if (!history.length) throw new Error("[Anthropic] no sendable message");

        // Of several system blocks, the last holds the clock and is never read back.
        for (const block of system.length > 1 ? system.slice(0, -1) : system) block.cache_control = CACHE;

        const body = { model: this._model, max_tokens: this._maxTokens, messages: history };
        if (system.length) body.system = system;
        if (this._thinking) body.thinking = this._thinking;
        if (withTools) {
            // The end of the request is read back by the next step. Without tools
            // there is no next step, so the mark would only cost the 25% write price.
            history.at(-1).content.at(-1).cache_control = CACHE;

            body.tools = tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.parameters ?? { type: "object", properties: {} },
            }));
            body.tools.at(-1).cache_control = CACHE;
        }
        return body;
    }

    /**
     * Streamed so the first token can be timed; the answer is used only once it
     * is complete.
     */
    async _send(messages, tools, details) {
        const body = this._request(messages, tools);

        // The SDK's own timeout stops counting when the headers arrive, so a
        // stream that stalls after that would hang for ever without this.
        const signal = AbortSignal.timeout(this._timeoutMs);
        const elapsed = startTimer();
        const stream = this._client.messages.stream(body, { signal });
        stream.on("connect", () => { details.requestId = stream.request_id ?? null; });
        stream.on("streamEvent", (event) => readEvent(event, details, elapsed));

        let res;
        try {
            res = await stream.finalMessage();
        } catch (err) {
            details.requestId ??= err?.requestID ?? null;
            details.errorCode = errorCode(err, { timedOut: signal.aborted, started: Boolean(stream.response) });
            // Status must survive in the message — classifyQuotaError reads it
            // to tell a per-minute burst from an exhausted daily bucket.
            throw new Error(`[Anthropic] API Error: ${err?.status ?? "no status"} ${err?.message ?? String(err)}`);
        }

        // A safety decline returns 200 with no usable content. Thrown so the
        // chain falls through to the next model instead of replying blankly.
        if (res.stop_reason === "refusal") {
            details.errorCode = "refusal";
            throw new Error(
                `[Anthropic] API Error: refusal (${res.stop_details?.category ?? "no category"})`
            );
        }

        const usage = readUsage(res);
        const blocks = res.content ?? [];
        const toolCalls = blocks
            .filter((b) => b.type === "tool_use")
            .map((b) => new ToolCall(b.name, b.input ?? {}, b.id));

        // Cut off inside a call, the SDK hands over the arguments that did
        // arrive as if they were all of them. Running that saves a wrong record.
        if (toolCalls.length && res.stop_reason !== "tool_use") {
            details.errorCode = "cut_off_tool_call";
            throw Object.assign(new Error(`[Anthropic] API Error: tool call cut off (${res.stop_reason})`), { usage });
        }

        const text = blocks
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("")
            .trim();

        return new LLMResponse({
            text: text || null,
            toolCalls,
            rawResponse: res,
            usage,
        });
    }
}

/** What one stream event says about the request: its model, its timing, how it ended. */
function readEvent(event, details, elapsed) {
    if (event.type === "message_start") details.servedModel = event.message.model ?? null;
    if (event.type === "message_delta") details.stopReason = event.delta.stop_reason ?? null;

    const opened = event.type === "content_block_start" ? event.content_block.type : null;
    const visible = opened === "tool_use" || (event.type === "content_block_delta" && event.delta.type === "text_delta" && event.delta.text);
    if (!visible && opened !== "thinking" && opened !== "redacted_thinking") return;

    const ms = elapsed();
    details.ttftMs ??= ms;
    if (visible) details.firstOutputMs ??= ms;
}

function errorCode(err, { timedOut, started }) {
    if (timedOut || err instanceof Anthropic.APIConnectionTimeoutError) return "timeout";
    if (err?.status) return String(err.status);
    if (err?.type) return err.type;
    if (started) return "stream_cut";
    return err instanceof Anthropic.APIConnectionError ? "connection" : null;
}

const textBlock = (text) => ({ type: "text", text: String(text) });

// The API puts nothing between blocks. The gap opens the later one, so a block
// stays the same, and cached, when another is added after it.
const textBlocks = (texts) => texts.map((text, i) => textBlock(i ? `\n\n${text}` : text));

/** Tool results are objects here and strings on the wire; empty is rejected. */
function asText(content) {
    if (content === null || content === undefined) return "(no content)";
    const text = typeof content === "object" ? JSON.stringify(content) : String(content);
    return text.trim() || "(no content)";
}

/**
 * usage -> the neutral shape.
 *
 * input_tokens EXCLUDES both cache figures here, where every other provider's
 * prompt count is the whole prompt. They are added back so `input` means the
 * same thing across providers and both stay subsets of it rather than
 * additions to it. output_tokens already includes the thinking; its count is
 * null when the API does not give one.
 */
function readUsage(res) {
    const u = res?.usage;
    if (!u) return null;

    const cached = u.cache_read_input_tokens || 0;
    const cacheWrite = u.cache_creation_input_tokens || 0;
    return makeUsage({
        input: (u.input_tokens || 0) + cached + cacheWrite,
        output: u.output_tokens || 0,
        reasoning: u.output_tokens_details?.thinking_tokens ?? null,
        cached,
        cacheWrite,
    });
}
