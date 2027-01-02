/**
 * Hand-run:  node src/test/testUsageMeter.js
 *
 * classifyQuotaError, then what cached tokens cost. Getting RPM vs RPD wrong is
 * expensive: an RPM block means
 * "space the loop out", an RPD block means "the day is over, no amount of
 * retrying or provider-switching on the same key helps". Both arrive as a
 * bare 429, so this mapping is what makes the logs actionable.
 *
 * No DB or network needed.
 */
import assert from "node:assert";
import { classifyQuotaError, startTurn } from "../agent/llm/usageMeter.js";
import { LLMResponse, ToolCall } from "../agent/llm/BaseLLMProvider.js";
import { reasoningTokens, requestStats } from "../eval/stats.js";
import { estimateCost, PRICES } from "../config/pricing.js";

const quotaFailure = (quotaId, retryDelay) => ({
  error: {
    code: 429,
    status: "RESOURCE_EXHAUSTED",
    details: [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
    ],
  },
});

const cases = [
  ["RPD (daily bucket gone)", quotaFailure("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "3600s"), "RPD"],
  ["RPM (per-minute burst)", quotaFailure("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "21s"), "RPM"],
  ["bare 429, short delay -> infer RPM", { message: "429 Too Many Requests retryDelay: 15s" }, "RPM"],
  ["bare 429, long delay -> infer RPD", { message: "429 Too Many Requests retryDelay: 7200s" }, "RPD"],
  ["bare 429, no signal", { message: "429 Too Many Requests" }, "UNKNOWN_429"],
  ["not a quota error", { message: "ECONNRESET socket hang up" }, "OTHER"],
];

let pass = 0;
for (const [name, err, want] of cases) {
  const got = classifyQuotaError(err);
  const ok = got.kind === want;
  if (ok) pass++;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name.padEnd(34)} -> ${got.kind}` +
      `${got.retryAfterSec != null ? ` (retry ${got.retryAfterSec}s)` : ""}` +
      `${ok ? "" : `  EXPECTED ${want}`}`
  );
}

const near = (got, want) => assert.ok(Math.abs(got - want) < 1e-12, `${got} is not ${want}`);

const costTests = [
  ["cache reads and writes are charged at their own rates", () => {
    const r = estimateCost("anthropic", "claude-haiku-5-5", { input: 20000, cached: 13000, cacheWrite: 5000, output: 1000 });
    near(r.listUsd, 0.001455);
    assert.strictEqual(r.cachePriced, true);
  }],
  ["every price entry states cachedIn, a number or null", () => {
    for (const [key, p] of Object.entries(PRICES)) assert.ok(p.cachedIn === null || Number.isFinite(p.cachedIn), key);
  }],
  ["no published cached price: full rate, and marked", () => {
    const r = estimateCost("gemini", "gemini-3.5-flash", { input: 10000, cached: 4000, output: 0 });
    near(r.listUsd, 0.015);
    assert.strictEqual(r.cachePriced, false);
    assert.strictEqual(estimateCost("gemini", "gemini-3.5-flash", { input: 10000, cached: 0 }).cachePriced, true);
  }],
  ["a published cached price is used", () => {
    const r = estimateCost("gemini", "gemini-3.5-flash-lite", { input: 10000, cached: 4000, output: 0 });
    near(r.listUsd, 0.00192);
    assert.strictEqual(r.cachePriced, true);
  }],
  ["a model with no entry costs null, not zero", () => {
    assert.strictEqual(estimateCost("cohere", "command-a-plus-05-2026", { input: 10, cached: 5 }).listUsd, null);
  }],
  ["a turn adds up cache counts and keeps the unpriced mark", () => {
    const meter = startTurn(1);
    meter.recordResult({ provider: "anthropic", model: "claude-haiku-5-5", ok: true, usage: { input: 100, output: 1, cached: 20, cacheWrite: 30 } });
    meter.recordResult({ provider: "anthropic", model: "claude-haiku-5-5", ok: false });
    assert.strictEqual(meter.summary().cost.cachePriced, true);
    meter.recordResult({ provider: "gemini", model: "gemini-3.5-flash", ok: true, usage: { input: 100, output: 1, cached: 50 } });
    const { tokens, cost, attempts } = meter.summary();
    assert.strictEqual(tokens.cached, 70);
    assert.strictEqual(tokens.cacheWrite, 30);
    assert.strictEqual(cost.cachePriced, false);
    assert.deepStrictEqual(attempts.map((a) => a.cacheWrite), [30, 0, 0]);
  }],
  ["a turn's two waits count from its start, failures and tools included", (t) => {
    let now = 5000;
    const realNow = performance.now;
    performance.now = () => now;
    t.after = () => { performance.now = realNow; };
    const wait = (ms) => { now += ms; };
    const call = new LLMResponse({ toolCalls: [new ToolCall("x", {})] });
    const meter = startTurn(1);
    wait(100);
    meter.recordResult({ ok: false, latencyMs: 100, details: { errorCode: "stream_cut" } });
    wait(60);
    meter.recordResult({ ok: true, latencyMs: 60, details: { ttftMs: 20, firstOutputMs: 30 }, response: call });
    assert.strictEqual(meter.summary().ttftMs, 120);
    assert.strictEqual(meter.summary().replyStartMs, null, "it asked for a tool, so there is no reply yet");
    wait(120);
    meter.recordResult({ ok: true, latencyMs: 50, details: { ttftMs: 10, firstOutputMs: 40, stopReason: "max_tokens" }, response: new LLMResponse({ text: "hi" }) });
    const s = meter.summary();
    assert.strictEqual(s.ttftMs, 120);
    assert.strictEqual(s.replyStartMs, 270);
    assert.strictEqual(s.attempts[2].stopReason, "max_tokens");
  }],
  ["reports leave out what older rows never measured", () => {
    const old = { tokens: { reasoning: 0 }, attempts: [{ ok: true, provider: "anthropic", reasoning: 0 }, { ok: false }] };
    const now = { tokens: { reasoning: 40 }, replyStartMs: 900, attempts: [{ ok: true, provider: "anthropic", reasoning: 40, ttftMs: 500, firstOutputMs: 800, stopReason: "max_tokens" }, { ok: false, errorCode: "timeout" }] };
    const r = requestStats([old, now]);
    assert.deepStrictEqual([r.requests, r.ttft.n, r.ttft.avg, r.turns, r.replyStart.n, r.cutOff], [2, 1, 500, 2, 1, 1]);
    assert.deepStrictEqual(r.errorCodes, { "not recorded": 1, timeout: 1 });
    assert.strictEqual(reasoningTokens(old), null);
    assert.strictEqual(reasoningTokens(now), 40);
  }],
];
for (const [name, fn] of costTests) {
  const t = {};
  try {
    fn(t);
    pass++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    console.log(`FAIL  ${name}\n      ${e.message}`);
  } finally {
    t.after?.();
  }
}

const total = cases.length + costTests.length;
console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
