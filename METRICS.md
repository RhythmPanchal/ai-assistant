# Measured results

Every figure comes from a committed eval or from production data (`Rasmalai-prod`, 898 logged agent turns, 2026-09-04 to 2026-11-28, a handful of users). Regenerate the production figures with:

```bash
node src/test/analyzeTurns.js
```

The script is read-only. Eval figures are in `src/test/eval/*-results.txt`.

## Latency (user chat turns, per month)

| Month | Turns | Median | p90 | p95 | Mean |
| --- | --- | --- | --- | --- | --- |
| Sep | 248 | 8.3s | 98.9s | 171.2s | 33.4s |
| Oct | 164 | 9.6s | 25.0s | 35.8s | 15.8s |
| Nov | 99 | 6.7s | 17.8s | 31.2s | 11.5s |

p95 fell 82% and the mean 66%. The median barely moved: the gain is in the tail. Turns over 200s went from 12 in September to 1 in October and 3 in November.

Changes behind it (several landed together, so the drop is not attributable to one): a 60s per-request timeout with fallback to the next provider (`a1a92a4`), removal of a 4,668-token schema-lookup tool, a rule to batch independent tool calls, a persona prompt cut from ~1,790 to ~1,150 tokens, and parallel tool execution.

## Cost and tokens (per turn)

| Month | Input tokens | List cost |
| --- | --- | --- |
| Sep | 31,550 | $0.0317 |
| Oct | 26,251 | $0.0313 |
| Nov | 25,257 | $0.0148 |

Input tokens fell 20% and list cost per turn 53%. The lead model was switched to Claude Haiku 5.5, which scored 20/24 on the tool-calling eval against 18/24 for Haiku 4.5 at about a tenth of the cost per request.

## Accuracy

- **Night routine (live model, graded on what landed in MongoDB):** fully correct runs 17/21 → 20/21, checks passed 154/165 → 242/243. The realistic night (lunch already logged, then a party dinner and a rickshaw) went 0/3 → 3/3. Duplicate expenses 3 → 0, calorie totals that disagreed with the meals 1 → 0. Run on fallback models, which is the harder case.
- **Onboarding flow:** 7/7 scenarios, 75/75 checks.
- **Diet macro data in production:** days whose protein, carbs and fat were all zero went from 21/39 (53.8%) to 0/13 (0%) after `a081ada` made macros required on every logged item.
- **Tool-calling eval (5 scenarios, 24 checks):** 20/24 on Haiku 5.5. Four failures are eval artifacts (two require a userId the model no longer sends, one asks for 7pm "today" at 22:20).

## Reliability

- 898/898 logged turns completed with a reply.
- 258 scheduled trigger jobs completed, 0 failed, 6 cancelled by the user.
- Tool-call success rate was 90.8% (Sep), 88.6% (Oct) and 93.8% (Nov), so it is roughly flat. The most failing tools are `insertSchedule`, `completeFlow` and `createRecord`.

## Not an improvement

- Turns that needed a provider fallback rose from 23.6% to 29.7% after the 2026-09-28 fix, because the new timeout moves slow calls to the next model sooner. Attempts per turn still fell from 2.57 to 2.28.
- The notes eval passed 6/13. It is a known gap, not a result to quote.
