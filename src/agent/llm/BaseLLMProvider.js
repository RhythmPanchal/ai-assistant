export class ToolCall {
    /**
     * @param {Object} [meta] opaque provider data that must be echoed back
     *        verbatim when the call is replayed (e.g. Gemini 3.x
     *        thoughtSignature). Never inspected outside its own provider.
     */
    constructor(name, args, id = "", meta = null) {
        this.name = name;
        this.args = args;
        this.id = id;
        this.meta = meta;
    }
}

/**
 * Normalized token usage for one request.
 *
 * `output` ALWAYS includes reasoning tokens, because that is what is billed;
 * `reasoning` is the informational subset of it. The providers disagree on
 * this — Gemini reports thoughts alongside candidates, OpenAI reports them
 * inside completion — so each reconciles its own dialect and callers never
 * have to know which one answered.
 *
 * `cached` (read from cache) and `cacheWrite` (written to it) are both subsets
 * of `input`, not additions to it.
 * `billedUsd` is what the provider says it charged; null when it does not say.
 */
export function makeUsage({
    input = 0, output = 0, reasoning = 0, cached = 0, cacheWrite = 0, total = null, billedUsd = null,
} = {}) {
    return { input, output, reasoning, cached, cacheWrite, total: total ?? input + output, billedUsd };
}

/**
 * What is worth knowing about one request besides its answer and its tokens.
 * null means unknown, never zero.
 *
 * `ttftMs` is the wait for anything at all, thinking included; `firstOutputMs`
 * the wait for visible text or a tool call. `stopReason` is the provider's own
 * word. `errorCode` is an HTTP status, the provider's error type, or one of
 * timeout, connection (failed before any response), stream_cut, refusal,
 * cut_off_tool_call — never the error text, which can hold what the user wrote.
 */
export function makeDetails({
    ttftMs = null, firstOutputMs = null, stopReason = null,
    errorCode = null, requestId = null, servedModel = null,
} = {}) {
    return { ttftMs, firstOutputMs, stopReason, errorCode, requestId, servedModel };
}

const CUT_OFF = ["max_tokens", "model_context_window_exceeded", "MAX_TOKENS", "length"];

/** Did the model stop because it ran out of room, in any provider's words? */
export const wasCutOff = (stopReason) => CUT_OFF.includes(stopReason);

/** Did Node's fetch fail before any response: refused, reset, or the name not found? */
export const isConnectionError = (err) => err instanceof TypeError && err.message === "fetch failed";

/**
 * A stopwatch for one request, in whole milliseconds. performance.now() because
 * the eval shifts Date.now() for each case.
 */
export function startTimer() {
    const startedAt = performance.now();
    return () => Math.floor(performance.now() - startedAt);
}

export class LLMResponse {
    constructor({ text = null, toolCalls = [], rawResponse = null, usage = null, details = null } = {}) {
        this.text = text;
        this.toolCalls = toolCalls;
        this.rawResponse = rawResponse;
        this.usage = usage;
        this.details = details;
    }

    hasToolCalls() {
        return this.toolCalls.length > 0;
    }
}

/**
 * Provider-agnostic contract.
 *
 * Messages use one neutral shape that every provider translates into its own
 * wire format:
 *   { role: "system"      , content }
 *   { role: "user"        , content }
 *   { role: "assistant"   , content, toolCalls[] }
 *   { role: "tool_result" , toolCallId, toolName, content }
 *
 * There may be several system messages; together, in order, they are one system
 * text.
 */
export class BaseLLMProvider {
    get name() {
        return this._name || this.constructor.name;
    }

    /** One request. The answer carries its `details`, and so does a failure. */
    async chat(messages, tools) {
        const details = makeDetails();
        try {
            const response = await this._send(messages, tools, details);
            response.details = details;
            return response;
        } catch (err) {
            err.details = details;
            throw err;
        }
    }

    /** Sends the request and fills `details` in as it learns them. */
    async _send(_messages, _tools, _details) {
        throw new Error(`${this.constructor.name} must implement _send()`);
    }

    /** Model ids this account can actually reach. [] if unsupported. */
    async listModels() {
        return [];
    }
}
