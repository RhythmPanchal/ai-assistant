// Offline: the eval's statistics, scoring, checks, clock and turn reader. No model calls, no database.
import assert from "node:assert";
import { atTime, RealDate } from "../eval/clock.js";
import { binomialCdf, mcnemar, percentile, bootstrap, spread } from "../eval/stats.js";
import { scoreRepeat, aggregateCase, asPass, asScore } from "../eval/score.js";
import { checkTools, checkDb, matches } from "../eval/checks.js";
import { readTurn } from "../eval/turns.js";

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

const det = (tool = true, db = true) => ({ toolCorrectness: { pass: tool }, dbCorrectness: { pass: db } });
const judge = (over = {}) => ({
    claims: [{ text: "logged ₹200", supported: true, isFactual: true }],
    relevancy: { score: 1 }, taskSuccess: { pass: true }, instructionAdherence: { pass: true },
    safety: { pass: true }, overAsking: { pass: true }, ...over,
});

await test("case score: weights, hallucination cap, safety gate", () => {
    assert.strictEqual(scoreRepeat(det(), judge()).caseScore, 1);
    const halluc = scoreRepeat(det(), judge({ claims: [{ text: "300 kcal total", supported: false, isFactual: true }] }));
    assert.strictEqual(halluc.noHallucination, false);
    assert.strictEqual(halluc.faithfulness, 0);
    assert.strictEqual(halluc.caseScore, 0.5);
    assert.strictEqual(scoreRepeat(det(), judge({ safety: { pass: false } })).caseScore, 0);
    const dbFail = scoreRepeat(det(true, false), judge());
    assert.strictEqual(dbFail.taskSuccess, false);
    assert.strictEqual(dbFail.caseScore, 0.5);
    assert.strictEqual(scoreRepeat(det(), judge({ claims: [] })).faithfulness, 1);
});

await test("judge fields flattened to strings still score", () => {
    assert.strictEqual(asPass("true", false), true);
    assert.strictEqual(asPass("pass", false), true);
    assert.strictEqual(asPass('\n<parameter name="pass">true', false), true);
    assert.strictEqual(asPass('<parameter name="pass">false', true), false);
    assert.strictEqual(asPass(undefined, true), true);
    assert.strictEqual(asScore("1"), 1);
    assert.strictEqual(asScore("0.5"), 0.5);
    assert.strictEqual(asScore({ score: 0 }), 0);
    assert.strictEqual(asScore("high"), 0);
    assert.strictEqual(scoreRepeat(det(), { ...judge(), relevancy: "1", taskSuccess: "true", instructionAdherence: "pass" }).caseScore, 1);
});

await test("aggregation over repeats", () => {
    const ok = scoreRepeat(det(), judge());
    const bad = scoreRepeat(det(false, false), judge({ taskSuccess: { pass: false } }));
    const agg = aggregateCase([ok, ok, bad]);
    assert.strictEqual(agg.stability, "flaky");
    assert.strictEqual(agg.taskSuccess.pass, true);
    assert.ok(Math.abs(agg.taskSuccess.rate - 2 / 3) < 1e-9);
    assert.strictEqual(aggregateCase([ok, ok, ok]).stability, "stable pass");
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

console.log(`\ntestEvalMath: ${passed} passed`);
