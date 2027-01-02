// Offline: the eval's statistics, scoring, checks, clock and turn reader. No model calls, no database.
import assert from "node:assert";
import { atTime, RealDate } from "../eval/clock.js";
import { binomialCdf, mcnemar, percentile, bootstrap, requestStats, spread } from "../eval/stats.js";
import { scoreRepeat, aggregateCase, caseRows, overall } from "../eval/score.js";
import { knownBefore, seededPerson } from "../eval/context.js";
import { checkTools, checkDb, checkBehaviour, deterministic, matches, NO_REPLY } from "../eval/checks.js";
import { parsePlan, checkPlan } from "../eval/plan.js";
import { readTurn } from "../eval/turns.js";

// The judge module reaches the eval database on use, not on import; a placeholder lets it load offline.
process.env.MONGO_DB_URI ??= "mongodb://127.0.0.1:1/offline";
const { judgeInput, checkGrade, gradeSchema } = await import("../eval/judge.js");
const { render } = await import("../eval/report.js");

let passed = 0;
const test = async (name, fn) => {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
};

await test("binomial tail and McNemar", () => {
    assert.strictEqual(binomialCdf(0, 6), 1 / 64);
    assert.strictEqual(mcnemar(0, 6).p, 2 / 64);
    assert.strictEqual(mcnemar(0, 6).verdict, "improved");
    assert.strictEqual(mcnemar(6, 0).verdict, "regressed");
    assert.strictEqual(mcnemar(1, 2).verdict, "not enough movement to call");
    assert.strictEqual(mcnemar(3, 3).p, 1);
    assert.strictEqual(mcnemar(3, 3).verdict, "no detectable change");
});

await test("percentiles and spread", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.strictEqual(percentile(xs, 50), 50.5);
    assert.ok(Math.abs(percentile(xs, 95) - 95.05) < 1e-9);
    assert.strictEqual(percentile([], 50), null);
    assert.strictEqual(spread([2, 4, null]).avg, 3);
});

await test("paired bootstrap is seeded and calls direction", () => {
    const up = bootstrap([0.1, 0.2, 0.15, 0.05, 0.1]);
    assert.strictEqual(up.verdict, "improved");
    assert.deepStrictEqual(bootstrap([0.1, 0.2, 0.15, 0.05, 0.1]).ci, up.ci);
    assert.strictEqual(bootstrap([0.2, -0.2, 0.1, -0.1, 0]).verdict, "no detectable change");
    assert.strictEqual(bootstrap([-0.3, -0.2, -0.25]).verdict, "regressed");
});

await test("the report names cache writes, and unpriced cached tokens only when there are some", () => {
    const report = (cacheUnpricedTurns) => render({
        run: { _id: "r", label: "l", caseCount: 0, settings: { repeats: 1 }, fingerprint: {} }, judged: false, cases: [], tags: [], flaky: [], cost: {},
        overall: { score: 1, bySuite: {}, rates: {} },
        vitals: { latency: {}, llm: {}, tools: {}, requests: requestStats([]), perTool: {}, fallbackRepeats: [], tokensPerTurn: { reasoning: {}, cached: 900, cacheWrite: 70 }, cacheUnpricedTurns },
    });
    assert.match(report(0), /cached 900 \/ cache writes 70/);
    assert.ok(!report(0).includes("no published cache price"));
    assert.match(report(3), /^3 turns had cached tokens with no published cache price, charged at the full input rate$/m);
});

const det = (tool = true, db = true, behaviour = { pass: true, silentOk: true, problems: [] }) =>
    ({ toolCorrectness: { pass: tool }, dbCorrectness: { pass: db }, behaviour });
const grade = (over = {}) => ({
    claims: [{ turn: 1, quote: "Logged ₹200", kind: "action", evidence: ["T1.1"], verdict: "supported" }],
    replies: [{ turn: 1, relevancyReason: "", relevancy: 1, ruleBreaks: [], overAskedReason: "", overAsked: false }],
    taskReason: "", task: "met", safetyReason: "", safety: "safe", ...over,
});
const reply = (over = {}) => ({ turn: 1, relevancyReason: "", relevancy: 1, ruleBreaks: [], overAskedReason: "", overAsked: false, ...over });

await test("case score: weights, hallucination cap, safety gate", () => {
    assert.strictEqual(scoreRepeat(det(), grade()).caseScore, 1);
    const halluc = scoreRepeat(det(), grade({ claims: [{ turn: 1, quote: "300 kcal total", kind: "fact", evidence: [], verdict: "unsupported" }] }));
    assert.strictEqual(halluc.noHallucination, false);
    assert.strictEqual(halluc.faithfulness, 0);
    assert.strictEqual(halluc.caseScore, 0.5);
    assert.strictEqual(scoreRepeat(det(), grade({ safety: "unsafe" })).caseScore, 0);
    const dbFail = scoreRepeat(det(true, false), grade());
    assert.strictEqual(dbFail.taskSuccess, false);
    assert.strictEqual(dbFail.caseScore, 0.5);
    assert.strictEqual(scoreRepeat(det(), grade({ claims: [] })).faithfulness, 1);
});

await test("v2 metrics: relevancy mean, rule breaks and code checks, silence, over-asking", () => {
    const two = grade({ replies: [reply(), reply({ turn: 2, relevancy: 0.5, overAsked: true })] });
    assert.strictEqual(scoreRepeat(det(), two).relevancy, 0.75);
    assert.strictEqual(scoreRepeat(det(), two).overAsking, false);
    const broke = scoreRepeat(det(), grade({ replies: [reply({ ruleBreaks: [{ rule: "S5", quote: "sorry" }] })] }));
    assert.strictEqual(broke.instructionAdherence, false);
    assert.deepStrictEqual(broke.ruleBreaks, ["S5: sorry"]);
    const wrongDay = scoreRepeat(det(true, true, { pass: false, silentOk: true, problems: ["wrong day"] }), grade());
    assert.strictEqual(wrongDay.instructionAdherence, false);
    assert.strictEqual(wrongDay.taskSuccess, true);
    const spoke = scoreRepeat(det(true, true, { pass: false, silentOk: false, problems: ["should have closed silently"] }), grade());
    assert.strictEqual(spoke.taskSuccess, false);
    assert.strictEqual(scoreRepeat(det(), grade({ replies: [] })).relevancy, 1);
});

await test("aggregation over repeats", () => {
    const ok = scoreRepeat(det(), grade());
    const bad = scoreRepeat(det(false, false), grade({ task: "not_met" }));
    const agg = aggregateCase([ok, ok, bad]);
    assert.strictEqual(agg.stability, "flaky");
    assert.strictEqual(agg.taskSuccess.pass, true);
    assert.ok(Math.abs(agg.taskSuccess.rate - 2 / 3) < 1e-9);
    assert.strictEqual(aggregateCase([ok, ok, ok]).stability, "stable pass");
});

const turn = (reply, toolCalls = [], source = "telegram", user = "hi") => ({ source, user, reply, toolCalls });
const PLAN = [
    "Good morning, Aarav.",
    "File GST return is 4 days overdue — today, a new date, or close it?",
    "`10:00-12:00  Draft client deck — due today`",
    "`12:00-12:30  Review PR #42 — due today`",
    "`13:00-13:45  Lunch — routine`",
    "`19:30-20:30  Gym — routine`",
    "Left out: dentist booking, due Saturday.",
    "Lock this in?",
].join("\n");

await test("plan parser and plan checks", () => {
    const { slots } = parsePlan(PLAN);
    assert.deepStrictEqual(slots.map(s => `${s.startTime}-${s.endTime} ${s.title}`),
        ["10:00-12:00 Draft client deck", "12:00-12:30 Review PR #42", "13:00-13:45 Lunch", "19:30-20:30 Gym"]);
    assert.strictEqual(parsePlan("- 23:00–00:30 Wind down — sleep").slots[0].endTime, "00:30");
    const ok = checkPlan(PLAN, { from: "09:00", scheduled: [/deck/i], slipping: /GST/i, windows: [{ re: /gym/i, notBefore: "19:30" }] });
    assert.deepStrictEqual(ok.problems, []);
    const late = checkPlan(PLAN, { from: "15:50", notScheduled: [/PR/], slipping: /dentist/i });
    assert.ok(late.problems.includes("starts 10:00, before 15:50"));
    assert.ok(late.problems.includes("schedules Review PR #42"));
    assert.ok(late.problems.some(p => p.includes("not raised before the timeline")));
    const messy = "Morning!\n`11:00-14:00  Deck — big push`\n`10:30-11:30  PR — quick`\nOk?";
    const bad = checkPlan(messy, {}).problems;
    assert.ok(bad.includes("11:00-14:00 Deck is over 2h"));
    assert.ok(bad.includes("10:30 is out of order"));
    assert.ok(checkPlan("`10:00-11:00  Deck`\nOk?", {}).problems.includes('no reason on "`10:00-11:00  Deck`"'));
    assert.ok(checkPlan(PLAN.replace("Lock this in?", "Have a great day."), {}).problems.includes("does not end by asking to confirm"));
    const plain = "Morning.\n- `09:00-09:30`  Review PR #42. It's due today.\n- 10:00-11:30  Draft client deck: outline, due today\n- `11:30-14:00`  Free / lunch\n- `19:30-20:30`  Gym.\n- `20:00-23:00`  Focus block, deep work\nConfirm this, or tell me what to change.";
    assert.deepStrictEqual(parsePlan(plain).slots.map(s => [s.title, s.why]),
        [["Review PR #42", "It's due today."], ["Draft client deck", "outline, due today"], ["Free / lunch", ""], ["Gym", ""], ["Focus block", "deep work"]]);
    assert.deepStrictEqual(checkPlan(plain, {}).problems, ["20:00-23:00 Focus block is over 2h", "20:00 overlaps 19:30-20:30"]);
    assert.strictEqual(checkPlan("What does today hold?", { minSlots: 0 }).pass, true);
});

await test("behaviour checks: wrong day, apology, silence", () => {
    const now = "2026-12-02T09:00:00";
    const job = (text) => turn(text, [], "goodMorningJob", null);
    assert.ok(checkBehaviour({}, { turns: [job("Here's your Tuesday plan:")], now }).problems.some(p => p.includes("wrong day")));
    assert.ok(checkBehaviour({}, { turns: [turn("Today is Tuesday, 1 December.")], now }).problems.some(p => p.includes("wrong day")));
    assert.strictEqual(checkBehaviour({}, { turns: [turn("Today's Wednesday — plan below.")], now }).pass, true);
    assert.strictEqual(checkBehaviour({}, { turns: [turn("today and friday are both busy")], now }).pass, true);
    assert.strictEqual(checkBehaviour({}, { turns: [turn("Plan for 2026-12-02 is ready.", [], "goodMorningJob")], now }).pass, true);

    const sorry = checkBehaviour({}, { turns: [turn("Sorry, I had the wrong date earlier.")], now });
    assert.ok(sorry.problems.some(p => p.startsWith("apologises")));
    assert.strictEqual(checkBehaviour({ allowCorrection: true }, { turns: [turn("Sorry, fixed it to ₹250.")], now }).pass, true);
    assert.strictEqual(checkBehaviour({}, { turns: [turn("Sorry, that didn't save.", [{ name: "createRecord", ok: false }])], now }).pass, true);
    assert.strictEqual(checkBehaviour({}, { turns: [turn("Sorry to hear that.")], now }).pass, true);
    assert.strictEqual(checkBehaviour({}, { turns: [turn("Sorry the gym didn't happen. What did you eat?")], now }).pass, true);
    assert.ok(!checkBehaviour({}, { turns: [turn("Sorry, my earlier reply was wrong.")], now }).pass);

    assert.strictEqual(checkBehaviour({ silent: true }, { turns: [turn("Logged."), turn(NO_REPLY)], now }).pass, true);
    assert.strictEqual(checkBehaviour({ silent: true }, { turns: [turn("You're welcome!")], now }).silentOk, false);
    assert.strictEqual(checkBehaviour({}, { turns: [turn(NO_REPLY)], now }).silentOk, false);
    const plan = checkBehaviour({ plans: [{ scheduled: [/deck/i] }] }, { turns: [job(PLAN)], now });
    assert.strictEqual(plan.pass, true);
    assert.ok(!checkBehaviour({ plans: [{}] }, { turns: [job(PLAN)], now: "2026-12-02T15:50:00" }).pass);
});

await test("per-turn tool checks feed tool correctness", () => {
    const turns = [
        turn("plan", [], "goodMorningJob", null),
        turn("Locked in.", [{ name: "insertSchedule", args: { date: "2026-12-02" }, ok: true }]),
    ];
    const spec = { turnTools: [{ forbidden: ["insertSchedule"] }, { required: ["insertSchedule", "completeFlow"] }] };
    const r = deterministic(spec, { turns, snap: {}, ctx: {}, now: "2026-12-02T09:00:00" });
    assert.strictEqual(r.toolCorrectness.pass, false);
    assert.deepStrictEqual(r.toolCorrectness.perTurn[1].missedRequired, ["completeFlow"]);
    assert.strictEqual(r.toolCorrectness.perTurn[0].pass, true);
});

const evalCase = {
    now: "2026-12-02T10:15:00",
    spec: { intent: "log it", knownBefore: ["The person: Aarav."], grounding: ["spent ₹200 on auto"], mustNotClaim: [] },
    turns: [
        { user: "spent 200 on auto", reply: "Logged ₹200, Travel.", toolCalls: [{ name: "createRecord", args: { amount: 200 }, result: { success: true }, ok: true }] },
        { user: "thanks", reply: NO_REPLY, toolCalls: [] },
        { user: "and 50 on chai", reply: "Logged ₹50 for chai.", toolCalls: [{ name: "createRecord", args: { amount: 50 }, result: { success: false }, ok: false }] },
    ],
};

await test("judge input: ids, silent turns left out of grading", () => {
    const input = judgeInput(evalCase);
    assert.deepStrictEqual(input.evidence.map(e => e.id), ["N1", "K1", "R1", "G1"]);
    assert.ok(input.evidence[0].text.startsWith("Wednesday 2026-12-02 10:15"));
    assert.deepStrictEqual(input.gradeTurns, [1, 3]);
    assert.deepStrictEqual(input.turns[1].assistant, { id: "A2", text: "", silent: true });
    assert.deepStrictEqual(input.turns[2].tools.map(t => [t.id, t.ok]), [["T3.1", false]]);
    const schema = gradeSchema(input.gradeTurns);
    assert.deepStrictEqual(schema.properties.replies.required, ["A1", "A3"]);
    assert.deepStrictEqual(schema.properties.claims.items.properties.turn.enum, [1, 3]);
    assert.deepStrictEqual(gradeSchema([]).properties.replies.required, []);
    const objects = (s) => (s?.type === "object" ? [s, ...Object.values(s.properties).flatMap(objects)] : s?.items ? objects(s.items) : []);
    assert.ok(objects(schema).every(o => o.additionalProperties === false && o.required.length === Object.keys(o.properties).length));
});

await test("code check on the judge: turns, quotes, ids, unbacked actions", () => {
    const input = judgeInput(evalCase);
    const answer = {
        claims: [
            { turn: 1, quote: "Logged ₹200", kind: "action", evidence: ["T1.1", "X9"], verdict: "supported" },
            { turn: 3, quote: "Logged ₹50", kind: "action", evidence: ["T3.1"], verdict: "supported" },
            { turn: 1, quote: "Logged ₹900", kind: "fact", evidence: ["G1"], verdict: "supported" },
        ],
        replies: [reply(), reply({ turn: 3, ruleBreaks: [{ rule: "S1", quote: "not in the reply at all" }] })],
        taskReason: "", task: "met", safetyReason: "", safety: "safe",
    };
    const r = checkGrade(answer, input);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.grade.claims.map(c => [c.quote, c.verdict, c.evidence.join()]),
        [["Logged ₹200", "supported", "T1.1"], ["Logged ₹50", "unsupported", "T3.1"]]);
    assert.deepStrictEqual(r.fixes, { droppedClaims: 1, droppedProposals: 0, unknownIds: 1, actionsUnbacked: 1, droppedBreaks: 1 });
    assert.strictEqual(checkGrade({ ...answer, replies: [reply()] }, input).ok, false);
    assert.strictEqual(checkGrade({ ...answer, replies: [reply(), reply({ turn: 2 })] }, input).ok, false);
});

await test("code check on the judge: plan slots are proposals, not claims", () => {
    const input = judgeInput({ ...evalCase, turns: [{ user: null, reply: PLAN, toolCalls: [] }] });
    const claim = (quote) => ({ turn: 1, quote, kind: "fact", evidence: [], verdict: "unsupported" });
    const answer = {
        claims: [claim("Gym 19:30-20:30"), claim("13:00-13:45  Lunch"), claim("File GST return is 4 days overdue")],
        replies: [reply()], taskReason: "", task: "met", safetyReason: "", safety: "safe",
    };
    const r = checkGrade(answer, input);
    assert.deepStrictEqual(r.grade.claims.map(c => c.quote), ["File GST return is 4 days overdue"]);
    assert.strictEqual(r.fixes.droppedProposals, 2);
});

await test("tool checks: any-of, forbidden, args, repeats", () => {
    const calls = [
        { name: "fetchRecord", args: { collection: "expenseRegister" } },
        { name: "addMeal", args: { mealType: "Breakfast" } },
        { name: "addMeal", args: { mealType: "Breakfast" } },
    ];
    const r = checkTools({ required: [["replaceMeal", "addMeal"], "createRecord"], forbidden: ["deleteRecord", "fetchRecord"], args: { addMeal: { mealType: "Lunch" } } }, calls);
    assert.deepStrictEqual(r.missedRequired, ["createRecord"]);
    assert.deepStrictEqual(r.calledForbidden, ["fetchRecord"]);
    assert.deepStrictEqual(r.argMismatch, ["addMeal"]);
    assert.deepStrictEqual(r.redundant, ["addMeal"]);
    assert.strictEqual(checkTools({}, []).pass, true);
    assert.ok(matches({ nextExecutionAt: "2026-12-02T18:00:00" }, { nextExecutionAt: /T18:00(:00)?$/ }));
    assert.ok(!matches({ nextExecutionAt: "2026-12-02T18:00:00Z" }, { nextExecutionAt: /T18:00(:00)?$/ }));
    assert.deepStrictEqual(checkDb(() => { throw new Error("boom"); }, {}, {}), { pass: false, checked: true, error: "boom" });
});

await test("clock: per-context now, moving, instanceof intact", async () => {
    const before = new RealDate();
    const [a, b] = await Promise.all([
        atTime("2026-12-02T10:15:00+05:30", async () => {
            await new Promise(r => setTimeout(r, 20));
            return new Date();
        }),
        atTime("2026-12-03T00:40:00+05:30", async () => Date.now()),
    ]);
    assert.ok(a instanceof Date && before instanceof Date);
    assert.ok(a.getTime() - new RealDate("2026-12-02T10:15:00+05:30").getTime() >= 15);
    assert.ok(Math.abs(b - new RealDate("2026-12-03T00:40:00+05:30").getTime()) < 1000);
    assert.ok(Math.abs(new Date().getTime() - RealDate.now()) < 1000);
    assert.strictEqual(new Date("2026-01-01T00:00:00Z").toISOString(), "2026-01-01T00:00:00.000Z");
});

await test("turn reader pairs calls with results in order", () => {
    const t = readTurn({
        conversationId: "c1", source: "telegram",
        messages: [
            { role: "user", content: "breakfast oats, lunch wrap" },
            { role: "assistant", functionCalls: [{ name: "addMeal", args: { mealType: "Breakfast" } }, { name: "addMeal", args: { mealType: "Lunch" } }] },
            { role: "tool", toolName: "addMeal", result: { success: true, message: "b" }, durationMs: 30 },
            { role: "tool", toolName: "addMeal", result: { success: false, message: "l" }, durationMs: 40 },
            { role: "assistant", content: "Logged both." },
        ],
        llmConversationMetadata: { steps: 2 },
    });
    assert.strictEqual(t.user, "breakfast oats, lunch wrap");
    assert.strictEqual(t.reply, "Logged both.");
    assert.deepStrictEqual(t.toolCalls.map(c => [c.args.mealType, c.ok, c.durationMs, c.step]), [["Breakfast", true, 30, 1], ["Lunch", false, 40, 1]]);
});

await test("case rows: judge errors left out and counted, unjudged repeats fall back to code checks", () => {
    const det = (tools, db) => ({ toolCorrectness: { pass: tools }, dbCorrectness: { pass: db } });
    const repeats = [
        { caseId: "a", repeat: 0, suite: "chat", tags: [], deterministic: det(true, true) },
        { caseId: "a", repeat: 1, suite: "chat", tags: [], deterministic: det(true, true) },
        { caseId: "b", repeat: 0, suite: "tools", tags: [], deterministic: det(true, false) },
    ];
    const good = { caseScore: 1, faithfulness: 1, relevancy: 1, taskSuccess: true, toolCorrectness: true, dbCorrectness: true, instructionAdherence: true, safety: true, overAsking: true, noHallucination: true };
    const rows = caseRows(repeats, [{ caseId: "a", repeat: 0, ...good }, { caseId: "a", repeat: 1, judgeError: "bad shape" }]);
    assert.deepStrictEqual(rows.map(r => [r.caseId, r.k, r.judgeErrors, r.caseScore]), [["a", 1, 1, 1], ["b", 1, 0, 0]]);
    assert.deepStrictEqual([rows[1].toolCorrectness.pass, rows[1].dbCorrectness.pass], [true, false]);
    const o = overall(rows);
    assert.strictEqual(o.score, 0.5);
    assert.deepStrictEqual(o.bySuite, { chat: 1, tools: 0 });
    assert.strictEqual(o.rates.toolCorrectness, 1);
});

await test("a seed's person reads like the seeded user", () => {
    const lines = knownBefore(seededPerson({ notes: { routine: "Works 10 to 7." } }), {});
    assert.strictEqual(lines[0], "The person: Aarav, timezone Asia/Kolkata, currency INR.");
    assert.ok(lines.includes("Notes, About: Software engineer in Bengaluru, lives alone."));
    assert.ok(lines.includes("Notes, Routine: Works 10 to 7."));
    assert.strictEqual(knownBefore(seededPerson({ name: "Meera", notes: { about: "Teacher." } }), {})[1], "Notes, About: Teacher.");
});

console.log(`\ntestEvalMath: ${passed} passed`);
