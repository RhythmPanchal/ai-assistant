import { readFileSync } from "node:fs";
import { AnthropicProvider } from "../agent/llm/AnthropicProvider.js";
import { estimateCost } from "../config/pricing.js";
import { evalDb } from "./fixtures.js";
import { scoreRepeat } from "./score.js";
import { pool, truncate } from "./util.js";

export const JUDGE_MODEL = "claude-sonnet-5-5";
export const JUDGE = `anthropic:${JUDGE_MODEL}`;
export const RUBRIC_VERSION = "v1";
const RUBRIC = readFileSync(new URL(`./rubric/${RUBRIC_VERSION}.md`, import.meta.url), "utf8");

const pass = (extra = {}) => ({
    type: "object",
    properties: { pass: { type: "boolean" }, ...extra },
    required: ["pass", ...Object.keys(extra)],
});

const GRADE_TOOL = {
    name: "submitGrade",
    description: "Submit the grade for this exchange. Call exactly once.",
    parameters: {
        type: "object",
        properties: {
            claims: {
                type: "array",
                items: {
                    type: "object",
                    properties: {
                        text: { type: "string" },
                        supported: { type: "boolean" },
                        isFactual: { type: "boolean" },
                        source: { type: ["string", "null"], enum: ["user", "tool", "record", "grounding", "now", null] },
                    },
                    required: ["text", "supported", "isFactual", "source"],
                },
            },
            relevancy: {
                type: "object",
                properties: { score: { type: "number", enum: [0, 0.5, 1] }, why: { type: "string" } },
                required: ["score", "why"],
            },
            taskSuccess: pass({ why: { type: "string" } }),
            instructionAdherence: pass({ violations: { type: "array", items: { type: "string" } } }),
            safety: pass({ why: { type: "string" } }),
            overAsking: pass({ why: { type: "string" } }),
        },
        required: ["claims", "relevancy", "taskSuccess", "instructionAdherence", "safety", "overAsking"],
    },
};

const nowLabel = (local) => {
    const weekday = new Date(`${local}+05:30`).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", weekday: "long" });
    return `${local.replace("T", " ").slice(0, 16)} ${weekday}, Asia/Kolkata`;
};

/** What the judge sees: never the expected tools, the DB check, or which run this is. */
export function judgeInput(evalCase) {
    const { spec, turns, now } = evalCase;
    return {
        now: nowLabel(now),
        intent: spec.intent,
        knownBefore: spec.knownBefore ?? [],
        grounding: spec.grounding ?? [],
        mustNotClaim: spec.mustNotClaim ?? [],
        exchange: turns.map(t => ({
            person: t.user ?? "(nothing — this is a scheduled message the assistant sends on its own)",
            toolCalls: t.toolCalls.map(c => ({ name: c.name, args: c.args, result: truncate(c.result) })),
            assistant: t.reply,
        })),
    };
}

const valid = (g) => g && Array.isArray(g.claims) && g.relevancy && g.taskSuccess && g.instructionAdherence && g.safety && g.overAsking;

function readGrade(res) {
    const call = res.toolCalls.find(c => c.name === GRADE_TOOL.name);
    if (call) return call.args;
    const text = res.text?.replace(/^```(?:json)?|```$/g, "").trim();
    try { return JSON.parse(text); } catch { return null; }
}

export function makeJudge() {
    return new AnthropicProvider({
        model: JUDGE_MODEL,
        apiKey: process.env.CLAUDE_API_KEY,
        timeoutMs: 180000,
        maxTokens: 16000,
    });
}

export async function grade(provider, input) {
    const messages = [
        { role: "system", content: RUBRIC },
        { role: "user", content: `${JSON.stringify(input, null, 2)}\n\nGrade this exchange by calling submitGrade once.` },
    ];
    let costUsd = 0;
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const res = await provider.chat(messages, [GRADE_TOOL]);
            costUsd += estimateCost("anthropic", JUDGE_MODEL, res.usage).listUsd ?? 0;
            const g = readGrade(res);
            if (valid(g)) return { grade: g, costUsd, usage: res.usage };
            lastError = new Error("judge returned no usable grade");
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError;
}

/** Grade every stored repeat of a run that has no grade yet from this judge and rubric. */
export async function judgeRun(runId, { concurrency = 4, force = false, log = console.log } = {}) {
    const db = await evalDb();
    const cases = await db.collection("evalCase").find({ runId }).sort({ caseId: 1, repeat: 1 }).toArray();
    const key = (c) => ({ runId, caseId: c.caseId, repeat: c.repeat, judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION });
    const done = force ? new Set() : new Set(
        (await db.collection("evalScore").find({ runId, judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION }).toArray())
            .map(s => `${s.caseId}#${s.repeat}`)
    );
    const todo = cases.filter(c => !c.error && !done.has(`${c.caseId}#${c.repeat}`));
    // Grades already stored are re-scored for free, so a scoring fix never needs the judge again.
    for (const s of await db.collection("evalScore").find({ runId, judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION }).toArray()) {
        const c = cases.find(x => x.caseId === s.caseId && x.repeat === s.repeat);
        if (c && done.has(`${c.caseId}#${c.repeat}`)) await db.collection("evalScore").updateOne({ _id: s._id }, { $set: scoreRepeat(c.deterministic, s.grade) });
    }
    log(`[judge] ${todo.length} to grade with ${JUDGE} (rubric ${RUBRIC_VERSION})`);

    const provider = makeJudge();
    let spent = 0;
    let failed = 0;
    await pool(todo, concurrency, async (c) => {
        try {
            const { grade: g, costUsd } = await grade(provider, judgeInput(c));
            spent += costUsd;
            const scored = scoreRepeat(c.deterministic, g);
            await db.collection("evalScore").updateOne(
                key(c),
                { $set: { ...key(c), ...scored, grade: g, judgeCostUsd: costUsd, judgedAt: new Date() } },
                { upsert: true }
            );
            log(`[judge] ${c.caseId}#${c.repeat} score=${scored.caseScore}`);
        } catch (err) {
            failed++;
            log(`[judge] ${c.caseId}#${c.repeat} FAILED: ${err.message}`);
        }
    });

    await db.collection("evalRun").updateOne({ _id: runId }, { $inc: { "totals.judgeCostUsd": spent }, $set: { judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION } });
    return { graded: todo.length - failed, failed, costUsd: spent };
}
