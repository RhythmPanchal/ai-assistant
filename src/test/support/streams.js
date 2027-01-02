/** A complete Messages API answer as the events the API streams it in. */
export function anthropicEvents({ content = [], stop_reason = "end_turn", stop_details, usage = {}, ...message }) {
    const { output_tokens = 0, output_tokens_details, ...inputUsage } = usage;
    return [
        { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", ...message, content: [], stop_reason: null, usage: { ...inputUsage, output_tokens: 1 } } },
        ...content.flatMap((block, index) => [
            { type: "content_block_start", index, content_block: emptied(block) },
            ...deltas(block).map((delta) => ({ type: "content_block_delta", index, delta })),
            { type: "content_block_stop", index },
        ]),
        { type: "message_delta", delta: { stop_reason, stop_sequence: null, ...(stop_details && { stop_details }) }, usage: { output_tokens, ...(output_tokens_details && { output_tokens_details }) } },
        { type: "message_stop" },
    ];
}

const emptied = (block) => ({ ...block, ...("text" in block && { text: "" }), ...("input" in block && { input: {} }) });

/** Split in two, so an answer only comes out right if the pieces are joined. */
function deltas(block) {
    const halves = (s) => [s.slice(0, s.length / 2), s.slice(s.length / 2)];
    if (block.type === "text") return halves(block.text).map((text) => ({ type: "text_delta", text }));
    if (block.type === "tool_use") return halves(JSON.stringify(block.input)).map((partial_json) => ({ type: "input_json_delta", partial_json }));
    return [{ type: "thinking_delta", thinking: "" }, { type: "signature_delta", signature: "sig" }];
}

/**
 * Events as a server-sent event response, for any provider. A number in the list
 * is a pause in ms. \`end\` is how the connection finishes: "close", "cut"
 * (dropped) or "hang" (silent until the caller's own limit aborts it).
 */
export function streamResponse(events, { signal, end = "close" } = {}) {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        async start(controller) {
            for (const event of events) {
                if (typeof event === "number") { await new Promise((r) => setTimeout(r, event)); continue; }
                controller.enqueue(encoder.encode(`${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`));
            }
            if (end === "close") controller.close();
            if (end === "cut") controller.error(new TypeError("terminated"));
            if (end === "hang") {
                // AbortSignal.timeout does not keep Node running; a real socket would.
                const alive = setInterval(() => {}, 1000);
                signal.addEventListener("abort", () => { clearInterval(alive); controller.error(signal.reason); });
            }
        },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_1" } });
}
