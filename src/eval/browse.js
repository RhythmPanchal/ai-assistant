// Read-only views of the eval for the admin console. Callers pass the eval db; nothing here imports the eval clock.
import { ALL_CASES, DATASET_VERSION } from "./cases/index.js";
import { knownBefore, seededPerson } from "./context.js";
import { judgeInput } from "./judge.js";
import { BINARY, caseRows, overall } from "./score.js";

// Regexes and check functions become the text a person reads.
const plain = (value) => JSON.parse(JSON.stringify(value, (k, v) => (v instanceof RegExp || typeof v === "function" ? String(v) : v)));

export function dataset() {
    return {
        version: DATASET_VERSION,
        cases: ALL_CASES.map(c => plain({
            id: c.id, suite: c.suite, tags: c.tags ?? [], now: c.now, userId: c.userId, job: c.job ?? null,
            input: c.input ?? null, turns: c.turns ?? null,
            knownBefore: knownBefore(seededPerson(c.seed?.user), c.seed),
            expect: c.expect,
        })),
    };
}

// A run is read with the judge that graded it last, which a re-grade can change after the run.
const judgeOf = (run) => ({ model: run.judgeModel ?? run.fingerprint?.judgeModel ?? null, rubric: run.rubricVersion ?? run.fingerprint?.rubricVersion ?? null });

const versions = (run) => {
    const f = run.fingerprint ?? {};
    const judge = judgeOf(run);
    return {
        gitSha: f.gitSha, promptHash: f.promptHash, toolSetHash: f.toolSetHash, skillSetHash: f.skillSetHash,
        "chains.conversation": f.chains?.conversation, "chains.goodMorning": f.chains?.goodMorning, "chains.goodNight": f.chains?.goodNight,
        datasetVersion: f.datasetVersion, judgeModel: judge.model, rubricVersion: judge.rubric,
    };
};

/** What differs from the run before; null for the first run. */
function changes(run, before) {
    if (!before) return null;
    const [a, b] = [versions(before), versions(run)];
    return Object.keys(b).filter(k => a[k] !== b[k]).map(k => ({ field: k, from: a[k] ?? null, to: b[k] ?? null }));
}

const head = (run) => ({
    id: run._id, label: run.label, note: run.note ?? null, status: run.status,
    startedAt: run.startedAt, finishedAt: run.finishedAt ?? null,
    caseCount: run.caseCount, repeats: run.settings?.repeats ?? null, suites: run.settings?.suites ?? null, only: run.settings?.only ?? null,
    judge: judgeOf(run), fingerprint: run.fingerprint ?? null, baselineRunId: run.baselineRunId ?? null,
    cost: { agentUsd: run.totals?.agentCostUsd ?? null, judgeUsd: run.totals?.judgeCostUsd ?? null },
});

const SCORE_FIELDS = { caseId: 1, repeat: 1, judgeError: 1, caseScore: 1, faithfulness: 1, relevancy: 1, ...Object.fromEntries(BINARY.map(m => [m, 1])) };
const REPEAT_FIELDS = { caseId: 1, repeat: 1, suite: 1, tags: 1, error: 1, "deterministic.toolCorrectness.pass": 1, "deterministic.dbCorrectness.pass": 1 };

async function load(db, run) {
    const { model, rubric } = judgeOf(run);
    const [repeats, scores] = await Promise.all([
        db.collection("evalCase").find({ runId: run._id }, { projection: REPEAT_FIELDS }).sort({ caseId: 1, repeat: 1 }).toArray(),
        db.collection("evalScore").find({ runId: run._id, judgeModel: model, rubricVersion: rubric }, { projection: SCORE_FIELDS }).toArray(),
    ]);
    const cases = caseRows(repeats, scores);
    const numbers = cases.length ? { judged: scores.some(s => !s.judgeError), judgeErrors: scores.filter(s => s.judgeError).length, ...overall(cases) } : null;
    return { repeats, scores, cases, numbers };
}

export async function listRuns(db) {
    const runs = await db.collection("evalRun").find({}).sort({ startedAt: -1 }).toArray();
    const numbers = await Promise.all(runs.map(run => load(db, run).then(r => r.numbers)));
    return runs.map((run, i) => ({ ...head(run), numbers: numbers[i], changed: changes(run, runs[i + 1]) }));
}

const clean = (s) => Boolean(s) && !s.judgeError && BINARY.every(m => s[m]);

export async function getRun(db, runId) {
    const run = await db.collection("evalRun").findOne({ _id: runId });
    if (!run) return null;
    const before = await db.collection("evalRun").find({ startedAt: { $lt: run.startedAt } }).sort({ startedAt: -1 }).limit(1).next();
    const { repeats, scores, cases, numbers } = await load(db, run);
    const scoreOf = new Map(scores.map(s => [`${s.caseId}#${s.repeat}`, s]));

    return {
        ...head(run), numbers, changed: changes(run, before),
        previous: before ? { id: before._id, label: before.label } : null,
        cases: cases.map(row => {
            const rs = repeats.filter(r => r.caseId === row.caseId).map(r => {
                const s = scoreOf.get(`${r.caseId}#${r.repeat}`);
                return { repeat: r.repeat, error: Boolean(r.error), judgeError: s?.judgeError ?? null, caseScore: s?.caseScore ?? null, clean: clean(s) && !r.error };
            });
            return { ...row, repeats: rs, toLookAt: rs.filter(r => r.clean).length * 2 <= rs.length };
        }),
    };
}

export async function getRunCase(db, runId, caseId) {
    const run = await db.collection("evalRun").findOne({ _id: runId });
    if (!run) return null;
    const { model, rubric } = judgeOf(run);
    const [repeats, scores] = await Promise.all([
        db.collection("evalCase").find({ runId, caseId }, { projection: { snapshot: 0 } }).sort({ repeat: 1 }).toArray(),
        db.collection("evalScore").find({ runId, caseId, judgeModel: model, rubricVersion: rubric }, { projection: { rawGrade: 0 } }).toArray(),
    ]);
    if (!repeats.length) return null;
    const [first] = repeats;
    const definition = ALL_CASES.find(c => c.id === caseId);

    return {
        runId, caseId, suite: first.suite, tags: first.tags, now: first.now, job: first.job,
        input: first.input, script: first.script, spec: first.spec,
        evidence: judgeInput(first).evidence,
        expect: definition ? plain(definition.expect) : null,
        sameDataset: run.fingerprint?.datasetVersion === DATASET_VERSION,
        repeats: repeats.map(r => ({
            repeat: r.repeat, error: r.error, durationMs: r.durationMs, metrics: r.metrics, opener: r.opener,
            turns: r.turns, deterministic: r.deterministic, score: scores.find(s => s.repeat === r.repeat) ?? null,
        })),
    };
}

export async function setNote(db, runId, note) {
    const { matchedCount } = await db.collection("evalRun").updateOne({ _id: runId }, { $set: { note } });
    return matchedCount > 0;
}
