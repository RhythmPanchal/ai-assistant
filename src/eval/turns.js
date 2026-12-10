/** One chatHistory document -> what was said, which tools ran with what, and the turn's metrics. */
export function readTurn(doc) {
    const toolCalls = [];
    const pending = [];
    let step = 0;
    let reply = null;

    for (const m of doc.messages ?? []) {
        if (m.role === "assistant" && m.functionCalls) {
            step++;
            for (const fc of m.functionCalls) {
                const call = { name: fc.name, args: fc.args ?? {}, result: null, ok: null, durationMs: null, step };
                toolCalls.push(call);
                pending.push(call);
            }
        } else if (m.role === "tool") {
            const i = pending.findIndex(p => p.name === m.toolName);
            const call = i === -1 ? null : pending.splice(i, 1)[0];
            if (call) {
                call.result = m.result ?? null;
                call.ok = m.result?.success !== false;
                call.durationMs = m.durationMs ?? null;
            }
        } else if (m.role === "assistant" && typeof m.content === "string") {
            reply = m.content;
        }
    }

    const user = doc.messages?.find(m => m.role === "user")?.content ?? null;
    return { conversationId: doc.conversationId, source: doc.source, at: doc.createdAt ?? null, user, reply, toolCalls, metrics: doc.llmConversationMetadata ?? null };
}
