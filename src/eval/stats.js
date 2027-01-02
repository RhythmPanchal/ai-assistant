import { wasCutOff } from "../agent/llm/BaseLLMProvider.js";

export const mean = (xs) => {
    const v = xs.filter(x => Number.isFinite(x));
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

/** Linear interpolation between closest ranks. */
export function percentile(values, p) {
    const v = values.filter(x => Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return null;
    const idx = (p / 100) * (v.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return v[lo] + (v[hi] - v[lo]) * (idx - lo);
}

export function spread(values) {
    return {
        n: values.filter(x => Number.isFinite(x)).length,
        avg: mean(values),
        p50: percentile(values, 50),
        p95: percentile(values, 95),
        p99: percentile(values, 99),
    };
}

/**
 * Waiting times, cut-off replies and failures over turns, each a chatHistory
 * metrics object. `requests` and `turns` are what each spread's `n` is out of.
 */
export function requestStats(turns) {
    const attempts = turns.flatMap(t => t.attempts ?? []);
    const served = attempts.filter(a => a.ok);
    const errorCodes = {};
    for (const { errorCode } of attempts.filter(a => !a.ok)) {
        errorCodes[errorCode ?? "not recorded"] = (errorCodes[errorCode ?? "not recorded"] ?? 0) + 1;
    }
    return {
        requests: served.length, turns: turns.length,
        ttft: spread(served.map(a => a.ttftMs)),
        firstOutput: spread(served.map(a => a.firstOutputMs)),
        replyStart: spread(turns.map(t => t.replyStartMs)),
        cutOff: served.filter(a => wasCutOff(a.stopReason)).length,
        errorCodes,
    };
}

/**
 * A turn's thinking tokens, or null when some request did not report them.
 * Anthropic's were not read before stopReason was stored, so its 0 on such a
 * row is unknown too.
 */
export function reasoningTokens({ tokens, attempts = [] }) {
    const unknown = attempts.some(a => a.ok && (a.reasoning === null || (a.provider === "anthropic" && a.stopReason === undefined)));
    return unknown ? null : tokens?.reasoning;
}

/** P(X <= k) for X ~ Binomial(n, 0.5). */
export function binomialCdf(k, n) {
    let term = 0.5 ** n;
    let total = 0;
    for (let i = 0; i <= k; i++) {
        total += term;
        term = term * (n - i) / (i + 1);
    }
    return Math.min(1, total);
}

/** b = passed on baseline only, c = passed on candidate only. Exact two-sided test. */
export function mcnemar(b, c) {
    const n = b + c;
    if (n < 6) return { b, c, p: null, verdict: "not enough movement to call" };
    const p = Math.min(1, 2 * binomialCdf(Math.min(b, c), n));
    const verdict = p >= 0.05 ? "no detectable change" : c > b ? "improved" : "regressed";
    return { b, c, p, verdict };
}

// Seeded so the same two runs always print the same interval.
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Paired bootstrap over per-case differences: CI95 of the mean difference. */
export function bootstrap(diffs, { iterations = 10000, seed = 1 } = {}) {
    const d = diffs.filter(x => Number.isFinite(x));
    if (!d.length) return null;
    const next = rng(seed);
    const means = new Array(iterations);
    for (let i = 0; i < iterations; i++) {
        let s = 0;
        for (let j = 0; j < d.length; j++) s += d[Math.floor(next() * d.length)];
        means[i] = s / d.length;
    }
    const ci = [percentile(means, 2.5), percentile(means, 97.5)];
    const verdict = ci[0] > 0 ? "improved" : ci[1] < 0 ? "regressed" : "no detectable change";
    return { delta: mean(d), ci, verdict, n: d.length };
}
