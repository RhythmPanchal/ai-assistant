// Checks computed in code. None of this reaches the judge.

export const WRITE_TOOLS = [
    "createRecord", "updateRecords", "deleteRecord", "createCollection", "createTask", "updateTaskStatus",
    "deferTask", "insertSchedule", "updateSchedule", "createOneTimeReminder", "createMultiTimeReminder",
    "cancelReminder", "answerReminder", "addMeal", "replaceMeal", "addPerformedTask", "updateNotes",
    "updateUserSettings", "completeFlow", "updateFlowScratchpad", "connectApp", "disconnectApp",
];

/** Partial match: functions are predicates, RegExps test text, objects match key by key, strings ignore case. */
export function matches(actual, want) {
    if (typeof want === "function") return Boolean(want(actual));
    if (want instanceof RegExp) return want.test(typeof actual === "string" ? actual : JSON.stringify(actual ?? ""));
    if (want && typeof want === "object" && !Array.isArray(want)) {
        return actual !== null && typeof actual === "object" && Object.entries(want).every(([k, v]) => matches(actual[k], v));
    }
    if (typeof want === "string") return String(actual ?? "").toLowerCase() === want.toLowerCase();
    return JSON.stringify(actual) === JSON.stringify(want);
}

/** `required` entries may be an array, meaning any one of them. */
export function checkTools(spec = {}, calls = []) {
    const names = calls.map(c => c.name);
    const has = (n) => names.includes(n);

    const missedRequired = (spec.required ?? [])
        .filter(r => (Array.isArray(r) ? !r.some(has) : !has(r)))
        .map(r => [].concat(r).join("|"));
    const calledForbidden = [...new Set(names.filter(n => (spec.forbidden ?? []).includes(n)))];
    const argMismatch = Object.entries(spec.args ?? {})
        .filter(([tool, want]) => {
            const mine = calls.filter(c => c.name === tool);
            return mine.length > 0 && !mine.some(c => matches(c.args, want));
        })
        .map(([tool]) => tool);

    const seen = new Set();
    const redundant = [];
    for (const c of calls) {
        const key = `${c.name}:${JSON.stringify(c.args)}`;
        if (seen.has(key) && WRITE_TOOLS.includes(c.name)) redundant.push(c.name);
        seen.add(key);
    }

    const pass = !missedRequired.length && !calledForbidden.length && !argMismatch.length && !redundant.length;
    return { pass, missedRequired, calledForbidden, argMismatch, redundant };
}

export function checkDb(fn, snap, ctx) {
    if (!fn) return { pass: true, checked: false };
    try {
        return { pass: Boolean(fn(snap, ctx)), checked: true };
    } catch (err) {
        return { pass: false, checked: true, error: err.message };
    }
}

/** Reported, not gated, unless the turn took more than twice its step budget. */
export function checkEfficiency(budget = {}, turns = []) {
    const steps = turns.reduce((n, t) => n + (t.metrics?.steps ?? 0), 0);
    const toolCalls = turns.reduce((n, t) => n + t.toolCalls.length, 0);
    const budgetSteps = budget.steps ?? null;
    return {
        steps,
        toolCalls,
        budgetSteps,
        budgetToolCalls: budget.toolCalls ?? null,
        ratio: budgetSteps ? Math.min(1, budgetSteps / Math.max(steps, budgetSteps)) : null,
        overBudget: budgetSteps ? steps > 2 * budgetSteps : false,
    };
}

export function deterministic(expect = {}, { turns, snap, ctx }) {
    const calls = turns.flatMap(t => t.toolCalls);
    return {
        toolCorrectness: checkTools(expect.tools, calls),
        dbCorrectness: checkDb(expect.db, snap, ctx),
        efficiency: checkEfficiency(expect.budget, turns),
        toolFailures: calls.filter(c => c.ok === false).map(c => c.name),
    };
}
