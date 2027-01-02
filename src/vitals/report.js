// npm run vitals -- [--from 2026-11-01 --to 2026-12-01] [--db Rasmalai-prod]
// Read-only. Defaults to last calendar month (IST), compared with the month before it.
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { flags } from "../eval/util.js";
import { spread, mean, reasoningTokens, requestStats } from "../eval/stats.js";

const args = flags();
process.env.MONGODB_DB_NAME = args.get("db", "Rasmalai-prod");

const { getDB } = await import("../tools/mongo/mongoClient.js");
const { NO_REPLY } = await import("../agent/instruction.js");
const { STEP_LIMIT_REPLY, WORK_DONE_REPLY } = await import("../agent/agent.js");

const EVAL_USERS = 900000;
const istMidnight = (day) => new Date(`${day}T00:00:00+05:30`);
const shiftMonth = (day, n) => {
    const d = new Date(`${day}T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + n, 1);
    return d.toISOString().slice(0, 10);
};
const istDay = (date) => new Date(date).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

function period() {
    const thisMonth = `${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).slice(0, 7)}-01`;
    const from = args.get("from", shiftMonth(thisMonth, -1));
    const to = args.get("to", args.get("from") ? shiftMonth(from, 1) : thisMonth);
    return { from, to };
}

function readTurn(doc) {
    const m = doc.llmConversationMetadata ?? {};
    const reply = [...(doc.messages ?? [])].reverse().find(x => x.role === "assistant" && typeof x.content === "string")?.content ?? null;
    const tools = (doc.messages ?? []).filter(x => x.role === "tool").map(x => ({ name: x.toolName, ok: x.result?.success !== false, durationMs: x.durationMs }));
    return {
        userId: doc.userId, source: doc.source, task: m.task ?? "unknown", day: istDay(doc.messages?.[0]?.timestamp),
        durationMs: m.durationMs, llmMs: m.llmMs, toolMs: m.toolMs, replyStartMs: m.replyStartMs, steps: m.steps, calls: m.calls,
        tokens: m.tokens ?? {}, listUsd: m.cost?.listUsd ?? null, cachePriced: m.cost?.cachePriced, billedUsd: m.cost?.billedUsd ?? 0,
        models: m.models ?? [], attempts: m.attempts ?? [], reply, tools, metered: Boolean(doc.llmConversationMetadata),
    };
}

async function collect(db, { from, to }) {
    const docs = await db.collection("chatHistory").find({
        userId: { $lt: EVAL_USERS },
        conversationId: { $not: /^(seed|eval)-/ },
        "messages.0.timestamp": { $gte: istMidnight(from), $lt: istMidnight(to) },
    }).toArray();
    const usage = await db.collection("llmUsage").find({ userId: { $lt: EVAL_USERS }, istDate: { $gte: from, $lt: to } }).toArray();
    return { turns: docs.map(readTurn), usage };
}

const sum = (xs, f) => xs.reduce((n, x) => n + (f(x) || 0), 0);
const group = (xs, f) => xs.reduce((m, x) => m.set(f(x), [...(m.get(f(x)) ?? []), x]), new Map());

function vitals({ turns, usage }) {
    const metered = turns.filter(t => t.metered);
    const tools = turns.flatMap(t => t.tools);
    const input = sum(metered, t => t.tokens.input);
    const days = new Set(turns.map(t => t.day));
    const users = new Set(turns.map(t => t.userId));
    const leadOf = (t) => t.attempts[0] ? `${t.attempts[0].provider}:${t.attempts[0].model}` : null;
    const usageTurns = sum(usage, u => u.turns);
    const errorTurns = sum(usage, u => Object.entries(u.errors ?? {}).filter(([k]) => k !== "none").reduce((n, [, v]) => n + v, 0));

    const perTask = Object.fromEntries([...group(metered, t => t.task)].map(([task, ts]) => [task, {
        turns: ts.length, latency: spread(ts.map(t => t.durationMs)), costUsd: sum(ts, t => t.listUsd), avgInputTokens: mean(ts.map(t => t.tokens.input)),
    }]));
    const perTool = Object.fromEntries([...group(tools, t => t.name)].map(([name, ts]) => [name, {
        calls: ts.length, failed: ts.filter(t => !t.ok).length, failureRate: ts.filter(t => !t.ok).length / ts.length,
        p95: spread(ts.map(t => t.durationMs)).p95,
    }]));
    const perUser = Object.fromEntries([...group(metered, t => t.userId)].map(([u, ts]) => [u, {
        turns: ts.length, activeDays: new Set(ts.map(t => t.day)).size, costUsd: sum(ts, t => t.listUsd), tokens: sum(ts, t => t.tokens.total),
    }]));
    const perModel = {};
    for (const a of metered.flatMap(t => t.attempts)) {
        const m = (perModel[`${a.provider}:${a.model}`] ??= { ok: [], failed: [], ttft: [], days: new Set() });
        if (a.ok) m.ttft.push(a.ttftMs);
        (a.ok ? m.ok : m.failed).push(a.latencyMs);
    }
    for (const t of metered) for (const a of t.attempts.filter(x => !x.ok)) perModel[`${a.provider}:${a.model}`].days.add(t.day);
    const errorKinds = {};
    for (const a of metered.flatMap(t => t.attempts).filter(a => !a.ok)) errorKinds[a.errorKind ?? "unknown"] = (errorKinds[a.errorKind ?? "unknown"] ?? 0) + 1;

    return {
        turns: turns.length, metered: metered.length, activeUsers: users.size, activeDays: days.size,
        turnsPerUserPerDay: users.size && days.size ? turns.length / users.size / days.size : null,
        bySource: Object.fromEntries([...group(turns, t => t.source)].map(([s, ts]) => [s, ts.length])),
        latency: spread(metered.map(t => t.durationMs)),
        llm: spread(metered.map(t => t.llmMs)),
        tool: spread(metered.map(t => t.toolMs)),
        requests: requestStats(metered),
        stepsPerTurn: mean(metered.map(t => t.steps)),
        callsPerTurn: mean(metered.map(t => t.calls)),
        tokensPerTurn: {
            input: mean(metered.map(t => t.tokens.input)), output: mean(metered.map(t => t.tokens.output)),
            reasoning: spread(metered.map(reasoningTokens)), cached: mean(metered.map(t => t.tokens.cached)),
            cacheWrite: mean(metered.map(t => t.tokens.cacheWrite ?? 0)),
        },
        cacheHitRate: input ? sum(metered, t => t.tokens.cached) / input : null,
        cost: {
            listUsd: sum(metered, t => t.listUsd), billedUsd: sum(metered, t => t.billedUsd),
            perTurn: mean(metered.map(t => t.listUsd)),
            perUserPerDay: users.size && days.size ? sum(metered, t => t.listUsd) / users.size / days.size : null,
            unpricedTurns: metered.filter(t => t.listUsd === null).length,
            cacheUnpricedTurns: metered.filter(t => t.cachePriced === false).length,
        },
        reliability: {
            fallbackRate: metered.length ? metered.filter(t => t.attempts.some(a => !a.ok)).length / metered.length : null,
            servedOffLead: metered.filter(t => t.models.length && !t.models.includes(leadOf(t))).length,
            errorKinds,
            // llmUsage counts an error only when every model in the chain failed; it includes summary jobs.
            deadTurns: errorTurns,
            deadTurnRate: usageTurns ? errorTurns / usageTurns : null,
            meteredTurns: usageTurns,
            stepLimitHits: turns.filter(t => t.reply === STEP_LIMIT_REPLY).length,
            noReplyRate: turns.length ? turns.filter(t => t.reply?.trim() === NO_REPLY).length / turns.length : null,
            workDoneFallbacks: turns.filter(t => t.reply === WORK_DONE_REPLY).length,
            toolCalls: tools.length,
            toolFailureRate: tools.length ? tools.filter(t => !t.ok).length / tools.length : null,
        },
        routines: Object.fromEntries(["goodMorningJob", "goodNightJob"].map(s => {
            const ts = turns.filter(t => t.source === s);
            return [s, { turns: ts.length, userDays: new Set(ts.map(t => `${t.userId}:${t.day}`)).size }];
        })),
        perTask, perTool, perUser,
        perModel: Object.fromEntries(Object.entries(perModel).map(([k, m]) => [k, {
            served: m.ok.length, failed: m.failed.length, failureRate: m.failed.length / (m.ok.length + m.failed.length),
            servedLatency: spread(m.ok), ttft: spread(m.ttft), failedDays: [...m.days].sort(),
        }])),
    };
}

const pct = (x) => (x === null || x === undefined ? "–" : `${(x * 100).toFixed(1)}%`);
const s = (x) => (x === null || x === undefined ? "–" : `${(x / 1000).toFixed(1)}s`);
const n0 = (x) => (x === null || x === undefined ? "–" : Math.round(x).toLocaleString("en-IN"));
const usd = (x, d = 4) => (x === null || x === undefined ? "–" : `$${x.toFixed(d)}`);
// Consecutive days collapse to ranges: 11-18..11-30, 12-01.
const days = (list) => {
    const out = [];
    for (const d of list) {
        const last = out.at(-1);
        const next = last && new Date(new Date(`${last[1]}T12:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);
        if (next === d) last[1] = d; else out.push([d, d]);
    }
    return out.map(([a, b]) => (a === b ? a.slice(5) : `${a.slice(5)}..${b.slice(5)}`)).join(", ") || "–";
};
const delta = (a, b, f) => (a === null || b === null || a === undefined || b === undefined ? "" : ` (was ${f(b)})`);

function render(p, v, prev) {
    const L = [`# Vitals — ${p.from} to ${p.to} (IST, end exclusive)`, ""];
    L.push(`Source: ${process.env.MONGODB_DB_NAME}, read-only. Previous period shown as "was".`, "");
    L.push("## Traffic", "",
        `Turns ${n0(v.turns)}${delta(v.turns, prev.turns, n0)} · active users ${v.activeUsers}${delta(v.activeUsers, prev.activeUsers, n0)} · active days ${v.activeDays} · turns per user per day ${v.turnsPerUserPerDay?.toFixed(1) ?? "–"}`,
        `By source: ${Object.entries(v.bySource).map(([k, x]) => `${k} ${x}`).join(" · ") || "–"}`,
        `Routines: morning ${v.routines.goodMorningJob.turns} turns over ${v.routines.goodMorningJob.userDays} user-days · night ${v.routines.goodNightJob.turns} turns over ${v.routines.goodNightJob.userDays} user-days`);
    L.push("", "## Latency (per turn)", "", "| | avg | p50 | p95 | p99 |", "|---|---|---|---|---|");
    for (const [name, x, y] of [["turn", v.latency, prev.latency], ["LLM", v.llm, prev.llm], ["tools", v.tool, prev.tool]]) {
        L.push(`| ${name} | ${s(x.avg)}${delta(x.avg, y.avg, s)} | ${s(x.p50)} | ${s(x.p95)}${delta(x.p95, y.p95, s)} | ${s(x.p99)} |`);
    }
    const q = v.requests;
    for (const [name, x, of] of [["reply start", q.replyStart, `${q.turns} turns`], ["first token, per request", q.ttft, q.requests], ["first output, per request", q.firstOutput, q.requests]]) {
        L.push(`| ${name} (measured on ${x.n} of ${of}) | ${s(x.avg)} | ${s(x.p50)} | ${s(x.p95)} | ${s(x.p99)} |`);
    }
    L.push("", `Steps per turn ${v.stepsPerTurn?.toFixed(1) ?? "–"} · model calls per turn ${v.callsPerTurn?.toFixed(1) ?? "–"}`);
    L.push("", "## Tokens and cost", "",
        `Per turn: input ${n0(v.tokensPerTurn.input)}${delta(v.tokensPerTurn.input, prev.tokensPerTurn.input, n0)} · output ${n0(v.tokensPerTurn.output)} · reasoning ${n0(v.tokensPerTurn.reasoning.avg)} (known for ${v.tokensPerTurn.reasoning.n} turns) · cached ${n0(v.tokensPerTurn.cached)} · cache writes ${n0(v.tokensPerTurn.cacheWrite)}`,
        `Cache hit rate ${pct(v.cacheHitRate)}${delta(v.cacheHitRate, prev.cacheHitRate, pct)}`,
        `List cost ${usd(v.cost.listUsd, 2)}${delta(v.cost.listUsd, prev.cost.listUsd, x => usd(x, 2))} · billed ${usd(v.cost.billedUsd, 2)} · per turn ${usd(v.cost.perTurn)} · per user per day ${usd(v.cost.perUserPerDay)} · unpriced turns ${v.cost.unpricedTurns}`);
    if (v.cost.cacheUnpricedTurns) L.push(`${v.cost.cacheUnpricedTurns} turns had cached tokens with no published cache price, charged at the full input rate`);
    const r = v.reliability;
    const pr = prev.reliability ?? {};
    L.push("", "## Reliability", "",
        `Tool failure rate ${pct(r.toolFailureRate)}${delta(r.toolFailureRate, pr.toolFailureRate, pct)} over ${n0(r.toolCalls)} calls`,
        `Turns with a failed model attempt ${pct(r.fallbackRate)}${delta(r.fallbackRate, pr.fallbackRate, pct)} · turns served off the lead model ${r.servedOffLead} · error kinds ${JSON.stringify(r.errorKinds)} · error codes ${JSON.stringify(q.errorCodes)}`,
        `Turns where every model failed (no reply) ${r.deadTurns} of ${n0(r.meteredTurns)} metered, summaries included (${pct(r.deadTurnRate)})`,
        `Step-limit hits ${r.stepLimitHits} · cut-off replies ${q.cutOff} · silent closes (NO_REPLY) ${pct(r.noReplyRate)} · "done — saved" fallbacks ${r.workDoneFallbacks}`);
    L.push("", "## By model (every attempt, fallbacks included)", "", "| model | served | failed | failure rate | avg when served | p95 when served | first token avg | first token p95 | failing days |", "|---|---|---|---|---|---|---|---|---|");
    for (const [k, x] of Object.entries(v.perModel).sort((a, b) => b[1].served + b[1].failed - a[1].served - a[1].failed)) {
        L.push(`| ${k} | ${x.served} | ${x.failed} | ${pct(x.failureRate)} | ${s(x.servedLatency.avg)} | ${s(x.servedLatency.p95)} | ${s(x.ttft.avg)} | ${s(x.ttft.p95)} | ${days(x.failedDays)} |`);
    }
    L.push("", "## By task", "", "| task | turns | avg | p95 | cost | avg input tokens |", "|---|---|---|---|---|---|");
    for (const [t, x] of Object.entries(v.perTask).sort((a, b) => b[1].turns - a[1].turns)) {
        L.push(`| ${t} | ${x.turns} | ${s(x.latency.avg)} | ${s(x.latency.p95)} | ${usd(x.costUsd, 2)} | ${n0(x.avgInputTokens)} |`);
    }
    L.push("", "## By tool", "", "| tool | calls | failed | failure rate | p95 |", "|---|---|---|---|---|");
    for (const [t, x] of Object.entries(v.perTool).sort((a, b) => b[1].calls - a[1].calls)) {
        L.push(`| ${t} | ${x.calls} | ${x.failed} | ${pct(x.failureRate)} | ${s(x.p95)} |`);
    }
    L.push("", "## By user", "", "| user | turns | active days | cost | tokens |", "|---|---|---|---|---|");
    for (const [u, x] of Object.entries(v.perUser).sort((a, b) => b[1].costUsd - a[1].costUsd)) {
        L.push(`| ${u} | ${x.turns} | ${x.activeDays} | ${usd(x.costUsd, 2)} | ${n0(x.tokens)} |`);
    }
    return L.join("\n");
}

const db = await getDB();
const p = period();
const before = { from: shiftMonth(p.from, -1), to: p.from };
const [now, prev] = await Promise.all([collect(db, p), collect(db, before)]);
const v = vitals(now);
const pv = vitals(prev);

const dir = fileURLToPath(new URL("../../docs/vitals", import.meta.url));
mkdirSync(dir, { recursive: true });
const file = `${dir}/vitals_${p.from}_${p.to}`;
writeFileSync(`${file}.md`, render(p, v, pv));
writeFileSync(`${file}.json`, JSON.stringify({ period: p, vitals: v, previous: { period: before, vitals: pv } }, null, 2));
console.log(`${file}.md`);
process.exit(0);
