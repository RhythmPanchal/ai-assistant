import { randomUUID } from "crypto";
import { GoogleGenAI } from "@google/genai";
import { BaseLLMProvider, LLMResponse, ToolCall, isConnectionError, makeUsage, startTimer } from "./BaseLLMProvider.js";

/**
 * The signature sent on a replayed function call that has no real one.
 *
 * Gemini 3.x rejects a whole request — "Function call is missing a
 * thought_signature in functionCall parts" — if ANY function call in the
 * history lacks a signature, and calls that did not come from a Gemini 3 turn
 * never have one: a call Cohere made after a 503, or one an older Gemini
 * returned. Before this, a single fallback step handed every remaining step of
 * the turn to the fallback model; in the night eval that model looped and saved
 * one ₹30 expense eight times.
 *
 * This value tells Gemini to skip validation for that call. Checked against the
 * live API on 2026-09-17: gemini-3.1-flash-lite answered 400 without a
 * signature and 200 with this one, and gemini-2.5-flash-lite — which does not
 * use signatures — accepted it too. A real signature always wins over it.
 */
export const FOREIGN_CALL_SIGNATURE = "skip_thought_signature_validator";

// Google ended the slowest requests at about this point by itself. A stream that
// stalls is not ended by anything else.
const DEFAULT_TIMEOUT_MS = 300000;

export class GeminiProvider extends BaseLLMProvider {
    constructor({ model, apiKey, timeoutMs } = {}) {
        super();
        const key = apiKey || process.env.GEMINI_API_KEY;
        if (!key) throw new Error("Gemini API key is required");
        this._client = new GoogleGenAI({ apiKey: key });
        if (!model) throw new Error("GeminiProvider requires a model id");
        this._model = model;
        this._name = "Gemini";
        this._timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    }

    async listModels() {
        const out = [];
        // The SDK returns an async pager, not an array.
        for await (const m of await this._client.models.list()) {
            const id = (m.name || "").replace(/^models\//, "");
            if (id) out.push(id);
        }
        return out.sort();
    }

    /** Neutral messages -> { systemInstruction, history, latest }. */
    _split(messages) {
        const system = [];
        const history = [];

        for (const msg of messages) {
            if (msg.role === "system") {
                system.push(msg.content);
            } else if (msg.role === "user") {
                history.push({ role: "user", parts: [{ text: msg.content || "" }] });
            } else if (msg.role === "assistant") {
                const parts = [];
                if (msg.content) parts.push({ text: msg.content });
                for (const tc of msg.toolCalls || []) {
                    const part = {
                        functionCall: { name: tc.name, args: tc.args, ...(tc.id && { id: tc.id }) },
                    };
                    // Gemini 3.x rejects a replayed call without a signature:
                    // "Function call is missing a thought_signature". Its own
                    // calls carry theirs back; any other call gets the placeholder.
                    part.thoughtSignature = tc.meta?.thoughtSignature ?? FOREIGN_CALL_SIGNATURE;
                    parts.push(part);
                }
                if (parts.length) history.push({ role: "model", parts });
            } else if (msg.role === "tool_result") {
                // Gemini carries tool results as a user-role functionResponse part.
                history.push({
                    role: "user",
                    parts: [
                        {
                            functionResponse: {
                                ...(msg.toolCallId && { id: msg.toolCallId }),
                                name: msg.toolName,
                                response: { result: msg.content },
                            },
                        },
                    ],
                });
            }
        }

        // The SDK's Chat owns the window; the newest turn goes via sendMessage.
        const latest = history.pop();
        return { systemInstruction: system.join("\n\n") || undefined, history, latest };
    }

    /**
     * Streamed so the first token can be timed; the answer is used only once it
     * is complete.
     */
    async _send(messages, tools, details) {
        const { systemInstruction, history, latest } = this._split(messages);
        if (!latest) throw new Error("[Gemini] no sendable message");

        const signal = AbortSignal.timeout(this._timeoutMs);
        const config = { systemInstruction, abortSignal: signal };
        // Copies, because the SDK rewrites the schemas it is given ("object" becomes
        // "OBJECT") and Claude refuses the next step of the turn with a 400.
        if (tools?.length) config.tools = [{ functionDeclarations: tools.map((t) => ({ ...t })) }];

        const chatSession = this._client.chats.create({ model: this._model, config, history });

        const onlyText = latest.parts.length === 1 && latest.parts[0].text !== undefined;
        const elapsed = startTimer();
        let stream;
        let response;
        try {
            stream = await chatSession.sendMessageStream({
                message: onlyText ? latest.parts[0].text : latest.parts,
            });
            response = await collect(stream, details, elapsed);
        } catch (err) {
            details.errorCode = signal.aborted ? "timeout"
                : err.status ? String(err.status)
                : stream ? "stream_cut"
                : isConnectionError(err) ? "connection" : null;
            throw err;
        }

        const usage = readUsage(response);
        // With thinking reported but never shown, when it began is unknown.
        if (!usage?.reasoning) details.ttftMs ??= details.firstOutputMs;

        const { parts } = response.candidates[0].content;
        const toolCalls = parts
            .filter((p) => p.functionCall)
            .map((p) => new ToolCall(
                p.functionCall.name,
                p.functionCall.args,
                p.functionCall.id || `call_${randomUUID().slice(0, 8)}`,
                p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : null
            ));

        const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("");

        return new LLMResponse({
            text: toolCalls.length ? null : text || null,
            toolCalls,
            rawResponse: response,
            usage,
        });
    }
}

/**
 * Join a stream's chunks into the response a plain request would have returned.
 *
 * Throws when no finishReason arrived. The SDK reports neither a connection
 * closed mid-answer nor an error sent inside the stream: both look like a
 * finished answer that may have only some of its tool calls. A blocked prompt
 * has no finishReason either, and stays an empty answer.
 */
async function collect(stream, details, elapsed) {
    const response = {};
    const candidate = {};
    const parts = [];
    let usageMetadata;

    for await (const chunk of stream) {
        const { content, ...rest } = chunk.candidates?.[0] ?? {};
        const added = content?.parts ?? [];
        Object.assign(response, chunk);
        Object.assign(candidate, rest);
        parts.push(...added);
        if (chunk.usageMetadata) usageMetadata = { ...usageMetadata, ...chunk.usageMetadata };

        if (added.some((p) => p.thought)) details.ttftMs ??= elapsed();
        if (added.some((p) => p.functionCall || (p.text && !p.thought))) details.firstOutputMs ??= elapsed();
        details.stopReason = candidate.finishReason ?? null;
        details.requestId = response.responseId ?? null;
        details.servedModel = response.modelVersion ?? null;
    }

    if (!candidate.finishReason && !response.promptFeedback?.blockReason) {
        throw new Error("[Gemini] the stream ended before the answer did");
    }
    return { ...response, usageMetadata, candidates: [{ ...candidate, content: { role: "model", parts } }] };
}

/**
 * usageMetadata -> the neutral shape.
 *
 * Gemini reports thoughts OUTSIDE candidatesTokenCount, so they are added into
 * `output` here; leaving them out would under-report the billable output of
 * every 3.x model. Google does not report a price, so billedUsd stays null.
 */
function readUsage(response) {
    const u = response?.usageMetadata;
    if (!u) return null;
    const reasoning = u.thoughtsTokenCount || 0;
    return makeUsage({
        input: u.promptTokenCount || 0,
        output: (u.candidatesTokenCount || 0) + reasoning,
        reasoning,
        cached: u.cachedContentTokenCount || 0,
        total: u.totalTokenCount ?? null,
    });
}
