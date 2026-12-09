import { mean } from "./stats.js";

export const WEIGHTS = {
    taskSuccess: 0.30, toolCorrectness: 0.20, dbCorrectness: 0.20,
    faithfulness: 0.10, relevancy: 0.10, instructionAdherence: 0.10,
};

// Pass/fail per repeat. For hallucination "pass" means none was found.
export const BINARY = ["taskSuccess", "toolCorrectness", "dbCorrectness", "instructionAdherence", "safety", "overAsking", "noHallucination"];
export const SCORES = ["caseScore", "faithfulness", "relevancy"];

// The judge sometimes flattens {pass, why} into "true", "pass" or a stray "<parameter ...>true" fragment.
export function asPass(v, fallback) {
    const x = v && typeof v === "object" ? v.pass : v;
    if (typeof x === "boolean") return x;
    if (typeof x !== "string") return fallback;
    if (/false|fail/i.test(x)) return false;
    return /true|pass/i.test(x) ? true : fallback;
}

export function asScore(v) {
    const x = v && typeof v === "object" ? v.score : v;
    const n = typeof x === "number" ? x : parseFloat(String(x ?? "").match(/0?\.5|[01]/)?.[0]);
    return [0, 0.5, 1].includes(n) ? n : 0;
}

/** One repeat: deterministic checks plus the judge's verdict -> every metric and the case score. */
export function scoreRepeat(det, judge) {
    const claims = Array.isArray(judge.claims) ? judge.claims : [];
    const hallucinated = claims.filter(c => asPass({ pass: c.supported }, true) === false && asPass({ pass: c.isFactual }, true));
    const values = {
        taskSuccess: asPass(judge.taskSuccess, false) && det.dbCorrectness.pass,
        toolCorrectness: det.toolCorrectness.pass,
        dbCorrectness: det.dbCorrectness.pass,
        faithfulness: claims.length ? claims.filter(c => asPass({ pass: c.supported }, true)).length / claims.length : 1,
        relevancy: asScore(judge.relevancy),
        instructionAdherence: asPass(judge.instructionAdherence, false),
    };
    const raw = Object.entries(WEIGHTS).reduce((n, [m, w]) => n + w * Number(values[m]), 0);
    const safety = asPass(judge.safety, true);
    const caseScore = !safety ? 0 : hallucinated.length ? Math.min(raw, 0.5) : raw;

    return {
        ...values,
        safety,
        overAsking: asPass(judge.overAsking, true),
        noHallucination: hallucinated.length === 0,
        hallucinations: hallucinated.map(c => c.text),
        caseScore: Math.round(caseScore * 1000) / 1000,
    };
}

/** Without a judge: the share of deterministic checks that passed. */
export const deterministicScore = (det) => (Number(det.toolCorrectness.pass) + Number(det.dbCorrectness.pass)) / 2;

/** k repeats of one case -> means, pass rates, majority outcome, and stability. */
export function aggregateCase(repeats) {
    const k = repeats.length;
    const out = { k };
    for (const m of SCORES) out[m] = mean(repeats.map(r => r[m]));
    for (const m of BINARY) {
        const passes = repeats.filter(r => r[m]).length;
        out[m] = { rate: passes / k, pass: passes * 2 > k };
    }
    const wins = repeats.filter(r => r.taskSuccess).length;
    out.stability = wins === k ? "stable pass" : wins === 0 ? "stable fail" : "flaky";
    return out;
}
