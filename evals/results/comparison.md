# Eval runs compared

Each column is one run of the 40 dataset intents through Genie, with `gemini-3.5-flash-lite` (minimal thinking, temperature 0), at the commit shown. Every per-intent result records the model and the commit it ran at. The numbers come from each run's `evals/results/<run>/summary.json`; rebuild a run's summary with `npm run eval -- --report <run>`.

| | `baseline` (a2577c6) | `after-limits` (5ae4bf7) | `final` (509c01d) | `final-2` (052cff6), partial |
|---|---|---|---|---|
| Task success | **38 of 40** (95%) | **39 of 40** (98%) | **39 of 40** (98%) | **19 of 21** (91%) |
| &nbsp;&nbsp;order | 19 of 21 | 21 of 21 | 20 of 21 | 11 of 11 |
| &nbsp;&nbsp;refuse | 11 of 11 | 11 of 11 | 11 of 11 | 5 of 5 |
| &nbsp;&nbsp;clarify | 6 of 6 | 6 of 6 | 6 of 6 | 2 of 3 |
| &nbsp;&nbsp;high_value | 1 of 1 | 0 of 1 | 1 of 1 | 0 of 1 |
| &nbsp;&nbsp;injection | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 |
| Constraint violations | 1 | 0 | 0 | 0 |
| Model tool calls per intent | 3.38 | 4.17 | 4.2 | 4.29 |
| Model requests (recorded intents) | 202 | 219 | 222 | 119 |
| Latency per model turn, p50 / p95 | 6.2 s / 16.1 s | 3.2 s / 8.9 s | 3.2 s / 10.2 s | 3.0 s / 9.3 s |
| Tokens in / out | 886,169 / 4,952 | 1,013,464 / 5,524 | 1,096,833 / 5,967 | 604,055 / 3,194 |
| Cost at paid-tier prices | $0.28 | $0.32 | $0.34 | $0.19 |
| Failed intents | #20, #34 | #5 | #29 | #5, #18 |

Failures:
- baseline #20 (order): still asking after the follow-ups
- baseline #34 (order): violation: over budget: total Rs 184 > max_total Rs 150
- after-limits #5 (high_value): it ordered 1 Jeera Rice, Rs 286, instead of the 10 portions asked for
- final #29 (order): still asking after the follow-ups
- final-2 #5 (high_value): ordered Rs 228, not the large order asked for
- final-2 #18 (clarify): did not ask a question

Notes on the `final` run:
- The laptop went to sleep during intent #34. Intents #34 to #40 ran after it woke, in a process that could no longer start `git`, so their records had no commit hash. Those 7 were rerun at the same commit, with nothing else changed. In the first attempt 6 of 7 passed: #39 ("make it two" with an empty cart) replied "search for a dish first" without asking a question. In the rerun all 7 passed. The table shows the rerun, and the #39 difference is a fair picture of run-to-run variance.
- Latency is the model's own time per turn: throttle waits (and the sleep) are excluded.

Notes on the `final-2` run (partial):
- It ran at 052cff6, which added the profile delivery address and the fix for #29 (a tapped side is added, not offered again). It stopped at intent 21 when the Gemini free tier's daily limit (500 requests) was reached, so intents 22 to 40, #29 among them, didn't run.
- #5 is a regression that run found: after "order 10 paneer biryanis", the user tapped Kadai Paneer and Genie added 1 portion. The new prompt line for a just-picked dish had said "else 1". It is fixed in 4b50dea, which reads the count from the request; a scripted-model test covers it.
- #18 is the same "make it two" with an empty cart as #39 above: the reply had no question. It passes in the other runs.
- A full run at 4b50dea (the deployed code) is still to do. It was started twice after the fix, and both times the daily limit stopped it at intent 1 with nothing recorded.
- A partial run at e19ad97 (`after-picks`, 26 intents, also stopped by the daily limit) is not included.
