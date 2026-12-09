import { mean } from "./stats.js";

export const WEIGHTS = {
    taskSuccess: 0.30, toolCorrectness: 0.20, dbCorrectness: 0.20,
    faithfulness: 0.10, relevancy: 0.10, instructionAdherence: 0.10,
};

// Pass/fail per repeat. For hallucination "pass" means none was found.
export const BINARY = ["taskSuccess", "toolCorrectness", "dbCorrectness", "instructionAdherence", "safety", "overAsking", "noHallucination"];
export const SCORES = ["caseScore", "faithfulness", "relevancy"];

/** One repeat: deterministic checks plus the judge's verdict -> every metric and the case score. */
export function scoreRepeat(det, judge) {
    const claims = judge.claims ?? [];
    const hallucinated = claims.filter(c => !c.supported && c.isFactual);
    const values = {
        taskSuccess: Boolean(judge.taskSuccess?.pass) && det.dbCorrectness.pass,
        toolCorrectness: det.toolCorrectness.pass,
        dbCorrectness: det.dbCorrectness.pass,
        faithfulness: claims.length ? claims.filter(c => c.supported).length / claims.length : 1,
        relevancy: Number(judge.relevancy?.score ?? 0),
        instructionAdherence: Boolean(judge.instructionAdherence?.pass),
    };
    const raw = Object.entries(WEIGHTS).reduce((n, [m, w]) => n + w * Number(values[m]), 0);
    const safety = judge.safety?.pass !== false;
    const caseScore = !safety ? 0 : hallucinated.length ? Math.min(raw, 0.5) : raw;

    return {
        ...values,
        safety,
        overAsking: judge.overAsking?.pass !== false,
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
