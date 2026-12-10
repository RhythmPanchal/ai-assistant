// npm run eval:report -- <runId> [--baseline <runId>]
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { evalDb } from "./fixtures.js";
import { JUDGE, RUBRIC_VERSION } from "./judge.js";
import { aggregateCase, BINARY, SCORES } from "./score.js";
import { bootstrap, mcnemar, mean, spread } from "./stats.js";

const FAILED = { caseScore: 0, faithfulness: 0, relevancy: 0, ...Object.fromEntries(BINARY.map(m => [m, false])), taskSuccess: false };
const GUARDED = ["datasetVersion", "judgeModel", "rubricVersion"];

const pct = (x) => (x === null || x === undefined ? "–" : `${(x * 100).toFixed(0)}%`);
const num = (x, d = 2) => (x === null || x === undefined ? "–" : Number(x).toFixed(d));
const ms = (x) => (x === null || x === undefined ? "–" : `${(x / 1000).toFixed(1)}s`);
const usd = (x) => (x === null || x === undefined ? "–" : `$${Number(x).toFixed(4)}`);

export async function summarise(runId) {
    const db = await evalDb();
    const run = await db.collection("evalRun").findOne({ _id: runId });
    if (!run) throw new Error(`no run ${runId}`);
    const repeats = await db.collection("evalCase").find({ runId }).sort({ caseId: 1, repeat: 1 }).toArray();
    const scores = await db.collection("evalScore").find({ runId, judgeModel: JUDGE, rubricVersion: RUBRIC_VERSION }).toArray();
    const scoreOf = new Map(scores.map(s => [`${s.caseId}#${s.repeat}`, s]));
    const judged = scores.length > 0;

    const byCase = new Map();
    for (const r of repeats) byCase.set(r.caseId, [...(byCase.get(r.caseId) ?? []), r]);

    const cases = [...byCase].map(([caseId, rs]) => {
        // A repeat the judge could not grade is left out of the case, and counted.
        const judgeErrors = rs.filter(r => scoreOf.get(`${caseId}#${r.repeat}`)?.judgeError).length;
        const scored = rs.filter(r => !scoreOf.get(`${caseId}#${r.repeat}`)?.judgeError).map(r => {
            if (r.error) return FAILED;
            const s = scoreOf.get(`${caseId}#${r.repeat}`);
            if (s) return s;
            const det = r.deterministic;
            return { ...FAILED, toolCorrectness: det.toolCorrectness.pass, dbCorrectness: det.dbCorrectness.pass, unjudged: true };
        });
        const last = rs.find(r => !r.error) ?? rs[0];
        const lastScore = scoreOf.get(`${caseId}#${last.repeat}`);
        const grade = lastScore?.grade;
        return {
            caseId, suite: last.suite, tags: last.tags, errors: rs.filter(r => r.error).length, judgeErrors,
            ...aggregateCase(scored.length ? scored : [FAILED]),
            sample: {
                replies: last.turns.map(t => t.reply),
                taskWhy: grade ? `${grade.task}: ${grade.taskReason}` : null,
                violations: lastScore?.ruleBreaks ?? [],
                behaviour: last.deterministic.behaviour?.problems ?? [],
                hallucinations: scored.flatMap(s => s.hallucinations ?? []),
                det: last.deterministic,
                error: rs.find(r => r.error)?.error?.split("\n")[0] ?? null,
            },
        };
    });

    const turns = repeats.flatMap(r => r.turns.filter(t => t.metrics));
    const calls = repeats.flatMap(r => r.turns.flatMap(t => t.toolCalls));
    const lead = (task) => run.fingerprint.chains?.[task]?.split(" -> ")[0];
    const fellBack = repeats.filter(r => r.metrics.models.some(m => ![lead("conversation"), lead("goodMorning"), lead("goodNight")].includes(m)));
    const input = turns.reduce((n, t) => n + (t.metrics.tokens?.input ?? 0), 0);
    const cached = turns.reduce((n, t) => n + (t.metrics.tokens?.cached ?? 0), 0);

    const perTool = {};
    for (const c of calls) {
        const t = (perTool[c.name] ??= { calls: 0, failed: 0, durations: [] });
        t.calls++;
        if (c.ok === false) t.failed++;
        if (Number.isFinite(c.durationMs)) t.durations.push(c.durationMs);
    }

    const suites = [...new Set(cases.map(c => c.suite))];
    const tags = [...new Set(cases.flatMap(c => c.tags))].map(tag => {
        const inTag = cases.filter(c => c.tags.includes(tag));
        return { tag, cases: inTag.length, failing: inTag.filter(c => !c.taskSuccess.pass).map(c => c.caseId) };
    }).filter(t => t.failing.length).sort((a, b) => b.failing.length / b.cases - a.failing.length / a.cases);

    const fixes = (k) => scores.reduce((n, s) => n + (s.judgeFixes?.[k] ?? 0), 0);
    const judgeCheck = {
        errors: scores.filter(s => s.judgeError).length,
        droppedClaims: fixes("droppedClaims"), droppedProposals: fixes("droppedProposals"), actionsUnbacked: fixes("actionsUnbacked"),
        droppedBreaks: fixes("droppedBreaks"), unknownIds: fixes("unknownIds"),
    };

    return {
        run, judged, cases, judgeCheck,
        overall: {
            score: mean(cases.map(c => c.caseScore)),
            bySuite: Object.fromEntries(suites.map(s => [s, mean(cases.filter(c => c.suite === s).map(c => c.caseScore))])),
            rates: Object.fromEntries(BINARY.map(m => [m, cases.filter(c => c[m].pass).length / cases.length])),
            faithfulness: mean(cases.map(c => c.faithfulness)),
            relevancy: mean(cases.map(c => c.relevancy)),
            hallucinationPerReply: repeats.length ? 1 - mean(cases.map(c => c.noHallucination.rate)) : null,
        },
        vitals: {
            turns: turns.length,
            latency: spread(turns.map(t => t.metrics.durationMs)),
            llm: spread(turns.map(t => t.metrics.llmMs)),
            tools: spread(turns.map(t => t.metrics.toolMs)),
            stepsPerTurn: mean(turns.map(t => t.metrics.steps)),
            tokensPerTurn: {
                input: mean(turns.map(t => t.metrics.tokens?.input)), output: mean(turns.map(t => t.metrics.tokens?.output)),
                reasoning: mean(turns.map(t => t.metrics.tokens?.reasoning)), cached: mean(turns.map(t => t.metrics.tokens?.cached)),
            },
            cacheHitRate: input ? cached / input : null,
            costPerTurn: mean(turns.map(t => t.metrics.cost?.listUsd)),
            toolCalls: calls.length,
            toolFailureRate: calls.length ? calls.filter(c => c.ok === false).length / calls.length : null,
            perTool: Object.fromEntries(Object.entries(perTool).map(([n, t]) => [n, { calls: t.calls, failed: t.failed, p95: spread(t.durations).p95 }])),
            fallbackRepeats: fellBack.map(r => `${r.caseId}#${r.repeat}`),
            errors: repeats.filter(r => r.error).length,
        },
        tags,
        flaky: cases.filter(c => c.stability === "flaky").map(c => c.caseId),
        cost: { agentUsd: run.totals?.agentCostUsd ?? null, judgeUsd: run.totals?.judgeCostUsd ?? null, durationMs: run.totals?.durationMs ?? null },
    };
}

export function compare(base, cand) {
    const fb = base.run.fingerprint;
    const fc = cand.run.fingerprint;
    const diff = Object.keys({ ...fb, ...fc })
        .filter(k => JSON.stringify(fb[k]) !== JSON.stringify(fc[k]))
        .map(k => ({ field: k, baseline: fb[k], candidate: fc[k] }));
    const blocked = diff.filter(d => GUARDED.includes(d.field)).map(d => d.field);
    if (!base.judged || !cand.judged) blocked.push("judge scores missing on one side");

    const b = new Map(base.cases.map(c => [c.caseId, c]));
    const paired = cand.cases.filter(c => b.has(c.caseId)).map(c => [b.get(c.caseId), c]);
    const steady = paired.filter(([x, y]) => x.stability !== "flaky" && y.stability !== "flaky");

    const binary = Object.fromEntries(BINARY.map(m => {
        const lost = steady.filter(([x, y]) => x[m].pass && !y[m].pass).length;
        const won = steady.filter(([x, y]) => !x[m].pass && y[m].pass).length;
        return [m, { baseline: base.overall.rates[m], candidate: cand.overall.rates[m], ...mcnemar(lost, won) }];
    }));
    const scores = Object.fromEntries(SCORES.map(m => [m, {
        baseline: mean(paired.map(([x]) => x[m])), candidate: mean(paired.map(([, y]) => y[m])),
        ...bootstrap(paired.map(([x, y]) => y[m] - x[m])),
    }]));
    const flipped = paired
        .filter(([x, y]) => x.taskSuccess.pass !== y.taskSuccess.pass)
        .map(([x, y]) => ({ caseId: y.caseId, from: x.taskSuccess.pass ? "pass" : "fail", to: y.taskSuccess.pass ? "pass" : "fail", baseline: x.sample, candidate: y.sample }));

    return { diff, blocked, paired: paired.length, excludedFlaky: paired.length - steady.length, binary, scores, flipped };
}

const LABEL = {
    taskSuccess: "Task success", toolCorrectness: "Tool correctness", dbCorrectness: "DB correctness",
    instructionAdherence: "Instruction adherence", safety: "Safety", overAsking: "No over-asking",
    noHallucination: "No hallucination", caseScore: "Case score", faithfulness: "Faithfulness", relevancy: "Relevancy",
};

export function render(cand, cmp) {
    const { run, overall, vitals: v } = cand;
    const L = [];
    L.push(`# Eval report — ${run._id}`, "");
    L.push(`Label **${run.label}** · ${run.caseCount} cases × ${run.settings.repeats} repeats · git ${run.fingerprint.gitSha} · judge ${run.fingerprint.judgeModel} (rubric ${run.fingerprint.rubricVersion}) · dataset ${run.fingerprint.datasetVersion}`);
    if (!cand.judged) L.push("", "> Not judged yet: only tool and DB correctness are real; the other metrics read as zero.");

    if (cmp) {
        L.push("", `## Verdict vs ${cmp.blocked.length ? "baseline — refused" : "baseline"}`, "");
        if (cmp.blocked.length) L.push(`No verdict: the runs differ in ${cmp.blocked.join(", ")}. Re-grade or re-run so only one thing changed.`);
        else {
            const moved = [...Object.entries(cmp.binary), ...Object.entries(cmp.scores)].filter(([, r]) => r.verdict === "improved" || r.verdict === "regressed");
            L.push(moved.length ? moved.map(([m, r]) => `**${LABEL[m]}** ${r.verdict}`).join(" · ") : "No metric moved beyond the noise.");
        }
        L.push("", "### What differs between the runs", "", "| field | baseline | candidate |", "|---|---|---|");
        for (const d of cmp.diff) L.push(`| ${d.field} | ${JSON.stringify(d.baseline)} | ${JSON.stringify(d.candidate)} |`);
        L.push("", `### Metrics (${cmp.paired} paired cases, ${cmp.excludedFlaky} flaky excluded from pass/fail tests)`, "",
            "| metric | baseline | candidate | change | verdict |", "|---|---|---|---|---|");
        for (const [m, r] of Object.entries(cmp.scores)) {
            L.push(`| ${LABEL[m]} | ${num(r.baseline)} | ${num(r.candidate)} | ${r.delta === undefined ? "–" : `${r.delta >= 0 ? "+" : ""}${num(r.delta)} [${num(r.ci?.[0])}, ${num(r.ci?.[1])}]`} | ${r.verdict ?? "–"} |`);
        }
        for (const [m, r] of Object.entries(cmp.binary)) {
            L.push(`| ${LABEL[m]} | ${pct(r.baseline)} | ${pct(r.candidate)} | −${r.b} / +${r.c} cases${r.p === null ? "" : `, p=${num(r.p, 3)}`} | ${r.verdict} |`);
        }
        if (cmp.flipped.length) {
            L.push("", "### Flipped cases (task success)", "");
            for (const f of cmp.flipped) {
                L.push(`- **${f.caseId}** ${f.from} → ${f.to}`);
                L.push(`  - before: ${JSON.stringify(f.baseline.replies.at(-1))} — ${f.baseline.taskWhy ?? ""}`);
                L.push(`  - after: ${JSON.stringify(f.candidate.replies.at(-1))} — ${f.candidate.taskWhy ?? ""}`);
            }
        }
    }

    L.push("", "## Scores", "", `Overall case score **${num(overall.score)}**`, "", "| suite | score |", "|---|---|");
    for (const [s, x] of Object.entries(overall.bySuite)) L.push(`| ${s} | ${num(x)} |`);
    L.push("", "| metric | value |", "|---|---|");
    for (const m of cand.judged ? BINARY : ["toolCorrectness", "dbCorrectness"]) L.push(`| ${LABEL[m]} (cases passing by majority) | ${pct(overall.rates[m])} |`);
    if (cand.judged) {
        L.push(`| Faithfulness (mean) | ${num(overall.faithfulness)} |`, `| Relevancy (mean) | ${num(overall.relevancy)} |`,
            `| Hallucination per reply | ${pct(overall.hallucinationPerReply)} |`);
    }

    L.push("", "## Speed, tokens, cost (per agent turn, eval traffic)", "", "| | avg | p50 | p95 | p99 |", "|---|---|---|---|---|");
    for (const [name, s] of [["turn latency", v.latency], ["LLM time", v.llm], ["tool time", v.tools]]) {
        L.push(`| ${name} | ${ms(s.avg)} | ${ms(s.p50)} | ${ms(s.p95)} | ${ms(s.p99)} |`);
    }
    L.push("", `Turns ${v.turns} · steps/turn ${num(v.stepsPerTurn, 1)} · tokens/turn in ${num(v.tokensPerTurn.input, 0)} / out ${num(v.tokensPerTurn.output, 0)} / reasoning ${num(v.tokensPerTurn.reasoning, 0)} / cached ${num(v.tokensPerTurn.cached, 0)} · cache hit ${pct(v.cacheHitRate)} · cost/turn ${usd(v.costPerTurn)}`);
    L.push(`Tool calls ${v.toolCalls} · tool failure rate ${pct(v.toolFailureRate)} · model fallbacks in ${v.fallbackRepeats.length} repeats · errors ${v.errors}`);
    L.push("", "| tool | calls | failed | p95 |", "|---|---|---|---|");
    for (const [n, t] of Object.entries(v.perTool).sort((a, b) => b[1].calls - a[1].calls)) L.push(`| ${n} | ${t.calls} | ${t.failed} | ${ms(t.p95)} |`);

    if (cand.tags.length) {
        L.push("", "## Failing clusters by tag", "");
        for (const t of cand.tags) L.push(`- **${t.tag}**: ${t.failing.length} of ${t.cases} fail — ${t.failing.join(", ")}`);
    }

    const failing = cand.cases.filter(c => !c.taskSuccess.pass || !c.instructionAdherence.pass || c.caseScore < 0.7 || c.errors);
    if (failing.length) {
        L.push("", "## Failing or weak cases", "");
        for (const c of failing) {
            const d = c.sample.det;
            const det = [
                ...d.toolCorrectness.missedRequired.map(x => `missed ${x}`),
                ...d.toolCorrectness.calledForbidden.map(x => `called forbidden ${x}`),
                ...d.toolCorrectness.argMismatch.map(x => `wrong args to ${x}`),
                ...d.toolCorrectness.redundant.map(x => `repeated ${x}`),
                ...(d.toolCorrectness.perTurn ?? []).flatMap(t => [
                    ...t.missedRequired.map(x => `turn ${t.turn + 1} missed ${x}`),
                    ...t.calledForbidden.map(x => `turn ${t.turn + 1} called ${x}`),
                    ...t.argMismatch.map(x => `turn ${t.turn + 1} wrong args to ${x}`),
                ]),
                ...(d.dbCorrectness.pass ? [] : [`DB check failed${d.dbCorrectness.error ? `: ${d.dbCorrectness.error}` : ""}`]),
            ];
            L.push(`- **${c.caseId}** (${c.suite}) score ${num(c.caseScore)} · task ${pct(c.taskSuccess.rate)} · ${c.stability}${c.errors ? ` · ${c.errors} errored` : ""}${c.judgeErrors ? ` · ${c.judgeErrors} not graded` : ""}`);
            if (c.sample.error) L.push(`  - error: ${c.sample.error}`);
            if (det.length) L.push(`  - checks: ${det.join("; ")}`);
            if (c.sample.behaviour.length) L.push(`  - behaviour: ${c.sample.behaviour.join("; ")}`);
            if (c.sample.taskWhy) L.push(`  - judge: ${c.sample.taskWhy}`);
            if (c.sample.violations.length) L.push(`  - rules: ${c.sample.violations.join("; ")}`);
            if (c.sample.hallucinations.length) L.push(`  - unsupported: ${[...new Set(c.sample.hallucinations)].join("; ")}`);
            L.push(`  - reply: ${JSON.stringify(c.sample.replies.at(-1))}`);
        }
    }

    if (cand.flaky.length) L.push("", "## Flaky (excluded from pass/fail tests)", "", cand.flaky.join(", "));
    const jc = cand.judgeCheck;
    if (cand.judged) {
        L.push("", "## Judge answers checked by code", "",
            `Not graded (judge error) ${jc.errors} · claims dropped, quote not in reply ${jc.droppedClaims} · plan slots graded as claims, dropped ${jc.droppedProposals} · "done" claims with no successful tool, overruled ${jc.actionsUnbacked} · rule breaks dropped, quote not in reply ${jc.droppedBreaks} · unknown evidence ids ${jc.unknownIds}`);
    }
    L.push("", "## Run cost", "", `Agent ${usd(cand.cost.agentUsd)} · judge ${usd(cand.cost.judgeUsd)} · wall time across cases ${ms(cand.cost.durationMs)}`);
    return L.join("\n");
}

export async function writeReport(runId, baselineRunId, dir) {
    const cand = await summarise(runId);
    const cmp = baselineRunId ? compare(await summarise(baselineRunId), cand) : null;
    const file = `${dir}/${runId}.md`;
    writeFileSync(file, render(cand, cmp));
    writeFileSync(`${dir}/${runId}.json`, JSON.stringify({ summary: { ...cand, run: { ...cand.run } }, comparison: cmp }, null, 2));
    return file;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    await import("dotenv/config");
    const { flags } = await import("./util.js");
    const args = flags();
    process.env.MONGODB_DB_NAME = args.get("db", "Rasmalai-eval");
    const [runId] = args.positional;
    if (!runId) { console.error("usage: npm run eval:report -- <runId> [--baseline <runId>]"); process.exit(1); }
    const dir = new URL("../../docs/eval-reports", import.meta.url).pathname;
    console.log(await writeReport(runId, args.get("baseline"), dir));
    process.exit(0);
}
