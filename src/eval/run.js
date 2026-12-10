// npm run eval -- [--suite chat,tools] [--only id,id] [--repeat 3] [--label x] [--baseline <runId>|latest]
//                 [--concurrency 4] [--no-judge] [--judge-only <runId>] [--aa <runId>] [--keep] [--verbose]
import "./clock.js";
import "dotenv/config";
import { execSync } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { format } from "node:util";
import { atTime, RealDate } from "./clock.js";
import { flags, hashFiles, pool, sha } from "./util.js";
import { knownBefore } from "./context.js";

const args = flags();
process.env.MONGODB_DB_NAME = args.get("db", "Rasmalai-eval");

const ROOT = new URL("../../", import.meta.url).pathname;
const REPORT_DIR = `${ROOT}docs/eval-reports`;

const [{ ensureIndexes }, { runAgent }, { runWithUserContext }, { openFlow }, { goodNightFlow }, { goodMorningJob }, { composeNightOpener },
    { resolveTaskChain }, { toolRegistry }, fixtures, { deterministic }, { judgeRun, JUDGE, RUBRIC_VERSION }, { loadCases, DATASET_VERSION }, { writeReport }] =
    await Promise.all([
        import("../tools/mongo/mongoClient.js"), import("../agent/agent.js"), import("../identity/userContext.js"),
        import("../scheduler/flows/activeFlowsRepo.js"), import("../agent/flows/goodNightFlow.js"),
        import("../scheduler/jobs/goodMorningJob.js"), import("../scheduler/jobs/goodNightJob.js"),
        import("../agent/llm/createProvider.js"), import("../agent/tools/ToolRegistry.js"), import("./fixtures.js"),
        import("./checks.js"), import("./judge.js"), import("./cases/index.js"), import("./report.js"),
    ]);
const { evalDb, wipe, seed, snapshot, turnsOf } = fixtures;

// Agent logs go to a file; the terminal shows one line per case.
const out = (line) => process.stdout.write(`${line}\n`);
function captureLogs(file) {
    if (args.has("verbose")) return;
    const stream = createWriteStream(file, { flags: "a" });
    const write = (...a) => stream.write(`${format(...a)}\n`);
    Object.assign(console, { log: write, info: write, warn: write, error: write, debug: write });
}

function fingerprint() {
    const git = (cmd) => { try { return execSync(cmd, { cwd: ROOT }).toString().trim(); } catch { return null; } };
    const dirty = git("git status --porcelain -- src") ? "+dirty" : "";
    const chains = Object.fromEntries(["conversation", "goodMorning", "goodNight"].map(t => [t, resolveTaskChain(t).map(e => `${e.provider}:${e.model}`).join(" -> ")]));
    return {
        gitSha: `${git("git rev-parse --short HEAD")}${dirty}`,
        promptHash: hashFiles(`${ROOT}src/agent/instruction.js`, `${ROOT}src/agent/flows`),
        toolSetHash: sha(JSON.stringify(toolRegistry.getToolDeclarations())),
        skillSetHash: hashFiles(`${ROOT}src/agent/skills`),
        chains,
        datasetVersion: DATASET_VERSION,
        rubricVersion: RUBRIC_VERSION,
        judgeModel: JUDGE,
    };
}

function sumMetrics(turns) {
    const ms = turns.map(t => t.metrics).filter(Boolean);
    const add = (f) => ms.reduce((n, m) => n + (f(m) || 0), 0);
    return {
        turns: turns.length,
        durationMs: add(m => m.durationMs), llmMs: add(m => m.llmMs), toolMs: add(m => m.toolMs),
        steps: add(m => m.steps), calls: add(m => m.calls),
        tokens: {
            input: add(m => m.tokens?.input), output: add(m => m.tokens?.output),
            reasoning: add(m => m.tokens?.reasoning), cached: add(m => m.tokens?.cached),
        },
        costUsd: add(m => m.cost?.listUsd),
        models: [...new Set(ms.flatMap(m => m.models ?? []))],
        failedAttempts: add(m => (m.attempts ?? []).filter(a => !a.ok).length),
    };
}

async function play(c, user) {
    const { userId } = user;
    const tz = user.timezone;
    const say = (text) => runWithUserContext(
        { userId, channel: "eval", reason: `eval:${c.id}` },
        () => runAgent(userId, text, "telegram")
    );

    let opener = null;
    if (c.job === "goodMorning") await goodMorningJob(user);
    if (c.job === "goodNight") {
        await openFlow({ userId, flowType: goodNightFlow.flowType, expiresAt: goodNightFlow.computeExpiry(tz) });
        opener = await composeNightOpener(userId, tz);
    }
    for (const text of c.input ? [c.input] : c.turns ?? []) await say(text);
    return opener;
}

async function runOne(c, repeat, runId) {
    const userId = c.userId + repeat * 10000;
    const started = RealDate.now();
    await wipe(userId);
    const { user, ids } = await seed(userId, c.seed);

    let error = null;
    let opener = null;
    try {
        opener = await atTime(`${c.now}+05:30`, () => play(c, user));
    } catch (err) {
        error = err.stack ?? err.message;
    }

    // A job turn's "user message" is the internal trigger; the judge sees it as a scheduled send.
    const turns = (await turnsOf(userId)).map(t => (/Job$/.test(t.source) ? { ...t, user: null } : t));
    if (opener) {
        const job = turns.find(t => t.source === "goodNightJob");
        if (job) job.reply = opener.text;
        else turns.unshift({ source: "goodNightJob", user: null, reply: opener.text, toolCalls: [], metrics: null });
    }
    const snap = await snapshot(userId);
    const replies = turns.map(t => t.reply);
    const ctx = { ids, opener, replies, reply: replies.at(-1) ?? null, calls: turns.flatMap(t => t.toolCalls) };
    const det = deterministic(c.expect, { turns, snap, ctx, now: c.now });
    if (!args.has("keep")) await wipe(userId);

    const doc = {
        runId, caseId: c.id, repeat, suite: c.suite, tags: c.tags ?? [], now: c.now, userId,
        input: c.input ?? null, script: c.turns ?? null, job: c.job ?? null,
        spec: {
            intent: c.expect.intent, knownBefore: knownBefore(user, c.seed),
            grounding: c.expect.grounding ?? [], mustNotClaim: c.expect.mustNotClaim ?? [],
        },
        turns: turns.map(({ source, at, user: said, reply, toolCalls, metrics }) => ({ source, at: at ?? null, user: said, reply, toolCalls, metrics })),
        opener, metrics: sumMetrics(turns), snapshot: snap, deterministic: det, error,
        durationMs: RealDate.now() - started, createdAt: new RealDate(),
    };
    const db = await evalDb();
    await db.collection("evalCase").replaceOne({ runId, caseId: c.id, repeat }, doc, { upsert: true });

    const mark = (ok) => (ok ? "✓" : "✗");
    out(`  ${error ? "ERROR" : "     "} ${c.id}#${repeat}  tools ${mark(det.toolCorrectness.pass)}  db ${mark(det.dbCorrectness.pass)}  behaviour ${mark(det.behaviour.pass)}  ${(doc.durationMs / 1000).toFixed(1)}s` +
        (error ? `  ${error.split("\n")[0]}` : ""));
    return doc;
}

async function ensureEvalIndexes(db) {
    await db.collection("evalCase").createIndex({ runId: 1, caseId: 1, repeat: 1 }, { unique: true });
    await db.collection("evalScore").createIndex({ runId: 1, caseId: 1, repeat: 1, judgeModel: 1, rubricVersion: 1 }, { unique: true });
}

async function latestBaseline(db) {
    const run = await db.collection("evalRun").find({ label: "baseline", status: "complete" }).sort({ startedAt: -1 }).limit(1).next();
    return run?._id ?? null;
}

async function main() {
    const db = await evalDb();
    mkdirSync(REPORT_DIR, { recursive: true });
    await ensureIndexes();
    await ensureEvalIndexes(db);

    const concurrency = Number(args.get("concurrency", 4));
    const judgeOnly = args.get("judge-only");
    if (judgeOnly) {
        captureLogs(`${REPORT_DIR}/${judgeOnly}.log`);
        const r = await judgeRun(judgeOnly, { concurrency, force: args.has("force"), log: out });
        out(`judged ${r.graded}, failed ${r.failed}, $${r.costUsd.toFixed(3)}`);
        const baseline = args.get("baseline") === "latest" ? await latestBaseline(db) : args.get("baseline");
        out(`report: ${await writeReport(judgeOnly, baseline, REPORT_DIR)}`);
        return;
    }

    const aa = args.get("aa");
    const previous = aa ? await db.collection("evalRun").findOne({ _id: aa }) : null;
    if (aa && !previous) throw new Error(`no run ${aa}`);
    const suites = previous?.settings.suites ?? args.get("suite")?.split(",") ?? null;
    const cases = loadCases({ suites, only: previous?.settings.only ?? args.get("only")?.split(",") ?? null });
    const repeats = previous?.settings.repeats ?? Number(args.get("repeat", 3));
    const label = aa ? `aa-${aa}` : args.get("label", "run");
    const baselineRunId = aa ?? (args.get("baseline") === "latest" ? await latestBaseline(db) : args.get("baseline"));

    const stamp = new RealDate().toISOString().replace(/[-:]/g, "").slice(0, 13);
    const runId = `run_${stamp}_${label.replace(/[^\w-]/g, "-")}`;
    captureLogs(`${REPORT_DIR}/${runId}.log`);

    await db.collection("evalRun").insertOne({
        _id: runId, label, startedAt: new RealDate(), status: "running", fingerprint: fingerprint(),
        settings: { repeats, concurrency, suites: suites ?? "all", only: args.get("only")?.split(",") ?? null },
        caseCount: cases.length, baselineRunId: baselineRunId ?? null,
    });
    out(`${runId}: ${cases.length} cases × ${repeats} repeats, ${concurrency} at a time`);

    const jobs = cases.flatMap(c => Array.from({ length: repeats }, (_, r) => [c, r]));
    const docs = await pool(jobs, concurrency, ([c, r]) => runOne(c, r, runId).catch(err => {
        out(`  ERROR ${c.id}#${r} could not be stored: ${err.message}`);
        return null;
    }));

    const stored = docs.filter(Boolean);
    const add = (f) => stored.reduce((n, d) => n + (f(d) || 0), 0);
    await db.collection("evalRun").updateOne({ _id: runId }, {
        $set: {
            finishedAt: new RealDate(),
            status: stored.length === jobs.length && stored.every(d => !d.error) ? "complete" : "partial",
            totals: {
                agentCostUsd: add(d => d.metrics.costUsd), judgeCostUsd: 0, durationMs: add(d => d.durationMs),
                tokens: { input: add(d => d.metrics.tokens.input), output: add(d => d.metrics.tokens.output), cached: add(d => d.metrics.tokens.cached) },
            },
        },
    });

    if (!args.has("no-judge")) {
        const r = await judgeRun(runId, { concurrency, log: out });
        out(`judged ${r.graded}, failed ${r.failed}, $${r.costUsd.toFixed(3)}`);
    }
    out(`report: ${await writeReport(runId, baselineRunId, REPORT_DIR)}`);
}

try {
    await main();
    process.exit(0);
} catch (err) {
    out(`eval failed: ${err.stack ?? err.message}`);
    process.exit(1);
}
