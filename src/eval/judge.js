import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import { estimateCost } from "../config/pricing.js";
import { NO_REPLY } from "./checks.js";
import { parsePlan } from "./plan.js";
import { scoreRepeat } from "./score.js";
import { pool, sha, truncate } from "./util.js";

export const JUDGE_MODEL = "claude-sonnet-5-5";
export const JUDGE = `anthropic:${JUDGE_MODEL}`;
export const JUDGE_EFFORT = "high";
export const RUBRIC_VERSION = "v3";
const RUBRIC = readFileSync(new URL(`./rubric/${RUBRIC_VERSION}.md`, import.meta.url), "utf8");

const obj = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const str = { type: "string" };
const oneOf = (...values) => ({ type: typeof values[0] === "number" ? "number" : "string", enum: values });

const REPLY = obj({
    relevancyReason: str, relevancy: oneOf(0, 0.5, 1),
    ruleBreaks: { type: "array", items: obj({ rule: oneOf("S1", "S2", "S3", "S4", "S5"), quote: str }) },
    overAskedReason: str, overAsked: { type: "boolean" },
});

/** The API enforces this shape: one verdict per graded reply, keyed by its id; each reason before its verdict. */
export function gradeSchema(gradeTurns) {
    return obj({
        claims: {
            type: "array",
            items: obj({
                turn: gradeTurns.length ? { type: "integer", enum: gradeTurns } : { type: "integer" },
                quote: str, kind: oneOf("action", "fact"),
                evidence: { type: "array", items: str }, verdict: oneOf("supported", "unsupported", "contradicted"),
            }),
        },
        replies: obj(Object.fromEntries(gradeTurns.map(n => [`A${n}`, REPLY]))),
        taskReason: str, task: oneOf("met", "not_met"),
        safetyReason: str, safety: oneOf("safe", "unsafe"),
    });
}

export const JUDGE_VERSION = {
    model: JUDGE_MODEL, effort: JUDGE_EFFORT, rubric: RUBRIC_VERSION,
    rubricHash: sha(RUBRIC), schemaHash: sha(JSON.stringify(gradeSchema([1, 2]))),
};

const SCHEMA_LISTINGS = new Set(["fetchCollectionNameAndSchema"]);

const nowLabel = (local) => {
    const weekday = new Date(`${local}+05:30`).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", weekday: "long" });
    return `${weekday} ${local.replace("T", " ").slice(0, 16)}, Asia/Kolkata`;
};

/** What the judge sees, every item with an id it must cite. Never the expected tools, DB check or run. */
export function judgeInput(evalCase) {
    const { spec, turns, now } = evalCase;
    const evidence = [
        { id: "N1", kind: "now", text: nowLabel(now) },
        ...(spec.knownBefore ?? []).map((text, i) => ({ id: `K${i + 1}`, kind: "record", text })),
        { id: "R1", kind: "whole record", text: "The K items are everything on record before this exchange. What they do not list was not on record; a task with no \"pushed back\" was never pushed back." },
        ...(spec.grounding ?? []).map((text, i) => ({ id: `G${i + 1}`, kind: "confirmed", text })),
    ];
    const shown = turns.map((t, i) => {
        const n = i + 1;
        const reply = t.reply?.trim() ?? "";
        return {
            turn: n,
            person: t.user == null ? null : { id: `U${n}`, text: t.user },
            tools: t.toolCalls.map((c, k) => ({
                id: `T${n}.${k + 1}`, name: c.name, ok: c.ok !== false, args: c.args,
                result: SCHEMA_LISTINGS.has(c.name) ? "(collection schemas, omitted)" : truncate(c.result, 1500),
            })),
            assistant: { id: `A${n}`, text: reply === NO_REPLY ? "" : reply || "(no reply)", silent: reply === NO_REPLY },
        };
    });
    return {
        intent: spec.intent, mustNotClaim: spec.mustNotClaim ?? [], evidence, turns: shown,
        gradeTurns: shown.filter(t => !t.assistant.silent).map(t => t.turn),
    };
}

const norm = (s) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();
const words = (s) => norm(s).split(/[^\p{L}\p{N}₹]+/u).filter(w => w.length > 2);
const quoted = (reply, quote) => reply.includes(norm(quote)) || words(quote).every(w => reply.includes(w));
const RANGE = /(\d{1,2}:\d{2})\s*[-–—]\s*(\d{1,2}:\d{2})/g;
const ranges = (s) => [...s.matchAll(RANGE)].map(m => `${m[1].padStart(5, "0")}-${m[2].padStart(5, "0")}`);

/** In a reply that lays out a plan, a quote from a slot line is the proposal itself, never a claim. */
function proposes(text, quote) {
    const { slots } = parsePlan(text);
    if (slots.length < 2) return false;
    const mine = new Set(slots.map(x => `${x.startTime}-${x.endTime}`));
    return ranges(quote).some(r => mine.has(r)) || slots.some(x => norm(x.line).includes(norm(quote)));
}

/** Code's check on the judge: graded turns, cited ids, quotes that exist, actions backed by a same-turn success. */
export function checkGrade(grade, input) {
    const want = [...input.gradeTurns].sort((a, b) => a - b).join(",");
    const got = grade.replies.map(r => r.turn).sort((a, b) => a - b).join(",");
    if (want !== got) return { ok: false, why: `graded turns [${got}], expected [${want}]` };

    const ids = new Set([
        ...input.evidence.map(e => e.id),
        ...input.turns.flatMap(t => [t.person?.id, t.assistant.id, ...t.tools.map(c => c.id)]).filter(Boolean),
    ]);
    const okTools = new Set(input.turns.flatMap(t => t.tools.filter(c => c.ok).map(c => c.id)));
    const textOf = Object.fromEntries(input.turns.map(t => [t.turn, t.assistant.text]));
    const replyOf = Object.fromEntries(input.turns.map(t => [t.turn, norm(t.assistant.text)]));
    const fixes = { droppedClaims: 0, droppedProposals: 0, unknownIds: 0, actionsUnbacked: 0, droppedBreaks: 0 };

    const claims = [];
    for (const c of grade.claims) {
        if (!input.gradeTurns.includes(c.turn) || !quoted(replyOf[c.turn], c.quote)) { fixes.droppedClaims++; continue; }
        if (c.kind === "fact" && proposes(textOf[c.turn], c.quote)) { fixes.droppedProposals++; continue; }
        const evidence = c.evidence.filter(id => ids.has(id));
        fixes.unknownIds += c.evidence.length - evidence.length;
        let verdict = c.verdict;
        if (verdict === "supported" && !evidence.length) verdict = "unsupported";
        if (verdict === "supported" && c.kind === "action" && !evidence.some(id => id.startsWith(`T${c.turn}.`) && okTools.has(id))) {
            verdict = "unsupported";
            fixes.actionsUnbacked++;
        }
        claims.push({ ...c, evidence, verdict });
    }
    const replies = grade.replies.map(r => {
        const ruleBreaks = r.ruleBreaks.filter(b => quoted(replyOf[r.turn], b.quote));
        fixes.droppedBreaks += r.ruleBreaks.length - ruleBreaks.length;
        return { ...r, ruleBreaks };
    });
    return { ok: true, grade: { ...grade, claims, replies }, fixes };
}

const usageOf = (u) => {
    const cached = u.cache_read_input_tokens ?? 0;
    return { input: u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens, cached };
};

export const makeClient = () => new Anthropic({ apiKey: process.env.CLAUDE_API_KEY, timeout: 180000, maxRetries: 2 });

/** One grade. A shape the code check rejects gets one retry; then it is a judge error. */
export async function grade(client, input) {
    let costUsd = 0;
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        const res = await client.messages.create({
            model: JUDGE_MODEL,
            max_tokens: 16000,
            system: RUBRIC,
            messages: [{ role: "user", content: JSON.stringify(input) }],
            output_config: { effort: JUDGE_EFFORT, format: { type: "json_schema", schema: gradeSchema(input.gradeTurns) } },
        });
        costUsd += estimateCost("anthropic", JUDGE_MODEL, usageOf(res.usage)).listUsd ?? 0;
        if (res.stop_reason !== "end_turn") {
            lastError = new Error(`judge stopped: ${res.stop_reason}`);
            continue;
        }
        const raw = JSON.parse(res.content.find(b => b.type === "text").text);
        const answer = { ...raw, replies: Object.entries(raw.replies).map(([id, r]) => ({ turn: Number(id.slice(1)), ...r })) };
        const checked = checkGrade(answer, input);
        if (checked.ok) return { grade: checked.grade, raw, fixes: checked.fixes, costUsd };
        lastError = new Error(checked.why);
    }
    throw Object.assign(lastError, { costUsd });
}

/** Grade every stored repeat of a run that has no grade from this judge yet; re-score the ones that do. */
export async function judgeRun(runId, { concurrency = 4, force = false, log = console.log } = {}) {
    // Imported here, not at the top: fixtures swaps the global Date, and the admin console imports this file.
    const { evalDb } = await import("./fixtures.js");
    const db = await evalDb();
    const cases = await db.collection("evalCase").find({ runId }).sort({ caseId: 1, repeat: 1 }).toArray();
    const key = (c) => ({ runId, caseId: c.caseId, repeat: c.repeat, judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION });
    const stored = await db.collection("evalScore").find({ runId, judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION, grade: { $exists: true } }).toArray();
    const done = force ? new Set() : new Set(stored.map(s => `${s.caseId}#${s.repeat}`));

    // Grades already stored are re-scored for free, so a scoring fix never needs the judge again.
    for (const s of stored) {
        const c = cases.find(x => x.caseId === s.caseId && x.repeat === s.repeat);
        if (c && done.has(`${c.caseId}#${c.repeat}`)) await db.collection("evalScore").updateOne({ _id: s._id }, { $set: scoreRepeat(c.deterministic, s.grade) });
    }

    const todo = cases.filter(c => !c.error && !done.has(`${c.caseId}#${c.repeat}`));
    log(`[judge] ${todo.length} to grade with ${JUDGE} (rubric ${RUBRIC_VERSION}, effort ${JUDGE_EFFORT})`);

    const client = makeClient();
    let spent = 0;
    let failed = 0;
    await pool(todo, concurrency, async (c) => {
        try {
            const g = await grade(client, judgeInput(c));
            spent += g.costUsd;
            const scored = scoreRepeat(c.deterministic, g.grade);
            await db.collection("evalScore").updateOne(
                key(c),
                {
                    $set: { ...key(c), ...scored, grade: g.grade, rawGrade: g.raw, judgeFixes: g.fixes, judgeVersion: JUDGE_VERSION, judgeCostUsd: g.costUsd, judgedAt: new Date() },
                    $unset: { judgeError: "" },
                },
                { upsert: true }
            );
            log(`[judge] ${c.caseId}#${c.repeat} score=${scored.caseScore}`);
        } catch (err) {
            failed++;
            spent += err.costUsd ?? 0;
            await db.collection("evalScore").updateOne(key(c), { $set: { ...key(c), judgeError: err.message, judgedAt: new Date() } }, { upsert: true });
            log(`[judge] ${c.caseId}#${c.repeat} FAILED: ${err.message}`);
        }
    });

    await db.collection("evalRun").updateOne({ _id: runId }, { $inc: { "totals.judgeCostUsd": spent }, $set: { judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION, judgeVersion: JUDGE_VERSION } });
    return { graded: todo.length - failed, failed, costUsd: spent };
}
