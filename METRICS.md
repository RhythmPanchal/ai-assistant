# Measured results

Every figure comes from a committed eval or from production data (`Rasmalai-prod`, 898 logged agent turns, 2026-09-04 to 2026-11-28, a handful of users), except the thinking times, which come from four direct live requests. Regenerate the production figures with:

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

## Prompt caching: before and after

What changed: Claude Haiku 5.5 reads the fixed part of the prompt from cache, and the clock moved from the middle of the system text to after everything that stays the same between turns, so that the cache holds. Only the open routine's state and live data, the chat history and the newest message come after it.

### Eval

73 cases, 3 repeats, 4 at a time, every turn answered by Claude Haiku 5.5. Graded by `claude-sonnet-5-5` at high effort with rubric v3.

| | Before | Old prompt, same day | After |
| --- | --- | --- | --- |
| Run | `run_20261210T0725_baseline-v2` | `run_20270102T1204_final-old` | `run_20270102T1204_final-new` |
| Date, commit | 2026-12-10, `c74f78f` | 2027-01-02, old prompt with the new timing | 2027-01-02, `93445b4` |
| Turns / requests | 312 / 687 | 312 / 678 | 312 / 678 |
| Case score | 0.858 | not graded | 0.873 |
| Task success | 86% | not graded | 84% |
| Tool / DB correctness, by case | 93% / 93% | - | 93% / 95% |
| Tool / DB / behaviour checks, of 219 runs | 203 / 202 / 202 | 205 / 203 / 203 | 207 / 208 / 200 |
| Instruction adherence | 71% | not graded | 71% |
| No hallucination | 93% | not graded | 89% |
| Safety | 100% | not graded | 100% |
| Flaky cases | 15 of 73 | not graded | 10 of 73 |
| Turn time, median / p95 / mean | 5.2s / 11.3s / 5.9s | 4.2s / 10.6s / 4.9s | 4.1s / 10.9s / 4.8s |
| Steps per turn | 2.2 | 2.2 | 2.2 |
| Input / output tokens per turn | 38,169 / 762 | 37,687 / 729 | 38,645 / 713 |
| Cached tokens per turn, read / written | 0 / 0 | 0 / 0 | 36,282 / 2,357 |
| List cost per turn | $0.004198 | $0.004133 | $0.001015 |

The after run also holds the food, morning and reminder fixes, so it measures them together with caching.

Case score: no detectable change, +0.02 (95% range -0.01 to +0.04). Relevancy improved, 0.90 to 0.93. Nothing else moved enough to call.

| Case score by suite | Before | After |
| --- | --- | --- |
| Chat | 0.906 | 0.935 |
| Morning | 0.728 | 0.690 |
| Night | 0.897 | 0.853 |
| Multiturn | 0.867 | 0.886 |
| Tools | 0.886 | 0.951 |

The eval report prints "No verdict" for this pair, because the baseline carries an old rubric label and the fingerprint of the case files changed. The 73 cases have the same messages, times and tags, and both runs have v3 grades from the same model.

Cost per turn fell about 75% here, with 94% of input read from cache. Eval cases run back to back, so this is higher than in real use. Do not quote it as the real saving: a replay of 423 production turns estimates about 32%.

### Speed, old prompt against new prompt on the same day

The two 2027-01-02 runs above, started together, 4 cases at a time each. Averaged per case, new minus old:

| | Difference | 95% range |
| --- | --- | --- |
| Turn time | -210 ms | -345 to -73 |
| Reply start, per turn | -213 ms | -349 to -78 |
| First token, per request | -28 ms | -40 to -15 |
| First visible output, per request | -96 ms | -166 to -21 |
| Thinking tokens, first request of a turn | -19 | -38 to +0.5 |

A small gain. Turns are also 1.1s faster than in the December run, but the old prompt is 1.0s faster than then too, so most of that is not from this change.

### Production

Turns answered only by Claude Haiku 5.5, 2026-11-03 to 2027-01-02, all with 0 cached tokens. Use these as the "before", not the November row above, which mixes in dearer Gemini models.

| Before | Turns | Median | p95 | Mean | Input tokens | List cost per turn |
| --- | --- | --- | --- | --- | --- | --- |
| All | 426 | 5.0s | 12.6s | 6.0s | 28,918 | $0.003394 |
| Typed by a person | 195 | 5.7s | 14.1s | 6.5s | 37,783 | $0.004315 |
| Scheduled jobs | 231 | 3.8s | 12.0s | 5.5s | 21,433 | $0.002617 |
| December only | 262 | 5.2s | 12.3s | 5.9s | 28,305 | $0.003329 |

After: not yet measured. It will come from `npm run vitals` for the first two full weeks after the deploy, next to December.

## Thinking time

Claude Haiku 5.5 thinks before it answers. Each request stores the wait for anything at all (`ttftMs`) and for the first visible text or tool call (`firstOutputMs`), so the gap is the thinking. Checked live on 2027-01-02 with four direct requests, no tools and no cache:

| Thinking tokens | First token | First output | Gap |
| --- | --- | --- | --- |
| 2,961 | 662 ms | 12,216 ms | 11,554 ms |
| 831 | 601 ms | 4,040 ms | 3,439 ms |
| 443 | 863 ms | 2,584 ms | 1,721 ms |
| 0 | 609 ms | 609 ms | 0 ms |

The gap grows with the thinking, about 4 ms per thinking token, so the split is usable.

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
