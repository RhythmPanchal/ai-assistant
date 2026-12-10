// Checks computed in code. None of this reaches the judge.
import { checkPlan } from "./plan.js";

export const NO_REPLY = "[[NO_REPLY]]";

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

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY = "(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?)(?:day)?|\\d{4}-\\d{2}-\\d{2}";
const TODAY_IS = new RegExp(`\\btoday(?:'s|\\s+is|\\s*[(,:—–-])\\s*(?:a\\s+)?(${DAY})\\b`, "gi");
const PLAN_DAY = new RegExp(`\\b(?:plan for|proposed for|happy)\\s+(?:a\\s+)?(${DAY})\\b|\\b(${DAY})(?:'s)?\\s+plan\\b`, "gi");
const CORRECTION = /\b(correction|my (?:mistake|bad|error)|i was wrong|i made a mistake|(?:had|got|gave) the (?:wrong )?(?:date|day)s?|wrong (?:date|day)s?|apologi[sz]e|sorry[,!.]?\s+(?:i\b|i'|my\b|for (?:the|my|that) (?:confusion|mistake|error|mix-?up)))/i;

/** What code can judge in the replies themselves: silence, the day named as today, and apologies for nothing. */
export function checkBehaviour(expect = {}, { turns, now }) {
    const replies = turns.map(t => t.reply?.trim() ?? "");
    const silent = replies.map(r => r === NO_REPLY);
    const silentOk = expect.silent ? silent.at(-1) && !silent.slice(0, -1).some(Boolean) : !silent.some(Boolean);

    const day = now.slice(0, 10);
    const weekday = DAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
    const wrongDays = [];
    turns.forEach((t, i) => {
        const patterns = /Job$/.test(t.source ?? "") ? [TODAY_IS, PLAN_DAY] : [TODAY_IS];
        for (const re of patterns) {
            for (const m of replies[i].matchAll(re)) {
                const said = (m[1] ?? m[2]).toLowerCase();
                if (/^\d/.test(said) ? said !== day : said.slice(0, 3) !== weekday) wrongDays.push(m[0]);
            }
        }
    });

    // An apology after a failed tool is honest; anywhere else the evidence shows no mistake to apologise for.
    const corrections = expect.allowCorrection ? [] : turns
        .filter((t, i) => !t.toolCalls?.some(c => c.ok === false) && replies[i] !== NO_REPLY)
        .map(t => t.reply?.match(CORRECTION)?.[0]).filter(Boolean);
    const plans = (expect.plans ?? []).map(({ reply = 0, ...spec }) => {
        const from = reply === 0 && !spec.from ? now.slice(11, 16) : spec.from;
        return { reply, ...checkPlan(replies[reply] ?? "", { ...spec, from }) };
    });

    const problems = [
        ...(silentOk ? [] : [expect.silent ? "should have closed silently" : "closed silently when a reply was due"]),
        ...wrongDays.map(w => `wrong day: "${w}"`),
        ...corrections.map(c => `apologises or corrects: "${c}"`),
        ...plans.flatMap(p => p.problems.map(x => `plan ${p.reply}: ${x}`)),
    ];
    return { pass: problems.length === 0, silentOk, problems, plans };
}

export function deterministic(expect = {}, { turns, snap, ctx, now }) {
    const calls = turns.flatMap(t => t.toolCalls);
    const whole = checkTools(expect.tools, calls);
    const perTurn = (expect.turnTools ?? []).map((spec, i) => ({ turn: i, ...checkTools(spec, turns[i]?.toolCalls ?? []) }));
    return {
        toolCorrectness: { ...whole, pass: whole.pass && perTurn.every(t => t.pass), perTurn },
        behaviour: checkBehaviour(expect, { turns, now }),
        dbCorrectness: checkDb(expect.db, snap, ctx),
        efficiency: checkEfficiency(expect.budget, turns),
        toolFailures: calls.filter(c => c.ok === false).map(c => c.name),
    };
}
