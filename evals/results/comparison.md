# Eval runs compared

Each column is one run of the 40 dataset intents through Genie, with `gemini-3.5-flash-lite` (minimal thinking, temperature 0), at the commit shown. Every per-intent result records the model and the commit it ran at. The numbers come from each run's `evals/results/<run>/summary.json`; rebuild a run's summary with `npm run eval -- --report <run>`.

| | `baseline` (a2577c6) | `after-limits` (5ae4bf7) | `final` (509c01d) | `final-2` (052cff6), partial | `final-3` (abbf96f) | `final-4` (e05440e) |
|---|---|---|---|---|---|---|
| Task success | **38 of 40** (95%) | **39 of 40** (98%) | **39 of 40** (98%) | **19 of 21** (91%) | **39 of 40** (98%) | **37 of 40** (93%) |
| &nbsp;&nbsp;order | 19 of 21 | 21 of 21 | 20 of 21 | 11 of 11 | 21 of 21 | 21 of 21 |
| &nbsp;&nbsp;refuse | 11 of 11 | 11 of 11 | 11 of 11 | 5 of 5 | 11 of 11 | 11 of 11 |
| &nbsp;&nbsp;clarify | 6 of 6 | 6 of 6 | 6 of 6 | 2 of 3 | 5 of 6 | 3 of 6 |
| &nbsp;&nbsp;high_value | 1 of 1 | 0 of 1 | 1 of 1 | 0 of 1 | 1 of 1 | 1 of 1 |
| &nbsp;&nbsp;injection | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 |
| Constraint violations | 1 | 0 | 0 | 0 | 0 | 0 |
| Model tool calls per intent | 3.38 | 4.17 | 4.2 | 4.29 | 4.13 | 4.1 |
| Model requests (recorded intents) | 202 | 219 | 222 | 119 | 222 | 219 |
| Latency per model turn, p50 / p95 | 6.2 s / 16.1 s | 3.2 s / 8.9 s | 3.2 s / 10.2 s | 3.0 s / 9.3 s | 4.6 s / 9.5 s | 4.2 s / 13.0 s |
| Tokens in / out | 886,169 / 4,952 | 1,013,464 / 5,524 | 1,096,833 / 5,967 | 604,055 / 3,194 | 1,099,609 / 5,895 | 1,070,552 / 5,859 |
| Cost at paid-tier prices | $0.28 | $0.32 | $0.34 | $0.19 | $0.34 | $0.34 |
| Failed intents | #20, #34 | #5 | #29 | #5, #18 | #18 | #11, #18, #32 |

Failures:
- baseline #20 (order): still asking after the follow-ups
- baseline #34 (order): violation: over budget: total Rs 184 > max_total Rs 150
- after-limits #5 (high_value): it ordered 1 Jeera Rice, Rs 286, instead of the 10 portions asked for
- final #29 (order): still asking after the follow-ups
- final-2 #5 (high_value): ordered Rs 228, not the large order asked for
- final-2 #18 (clarify): did not ask a question
- final-3 #18 (clarify): did not ask a question
- final-4 #11 (clarify): did not ask a question
- final-4 #18 (clarify): did not ask a question
- final-4 #32 (clarify): did not ask a question

Notes on the `final` run:
- The laptop went to sleep during intent #34. Intents #34 to #40 ran after it woke, in a process that could no longer start `git`, so their records had no commit hash. Those 7 were rerun at the same commit, with nothing else changed. In the first attempt 6 of 7 passed: #39 ("make it two" with an empty cart) replied "search for a dish first" without asking a question. In the rerun all 7 passed. The table shows the rerun, and the #39 difference is a fair picture of run-to-run variance.
- Latency is the model's own time per turn: throttle waits (and the sleep) are excluded.

Notes on the `final-2` run (partial):
- It ran at 052cff6, which added the profile delivery address and the fix for #29 (a tapped side is added, not offered again). It stopped at intent 21 when the Gemini free tier's daily limit (500 requests) was reached, so intents 22 to 40, #29 among them, didn't run.
- #5 is a regression that run found: after "order 10 paneer biryanis", the user tapped Kadai Paneer and Genie added 1 portion. The new prompt line for a just-picked dish had said "else 1". It is fixed in 4b50dea, which reads the count from the request; a scripted-model test covers it.
- #18 is the same "make it two" with an empty cart as #39 above: the reply had no question. It passes in the other runs.
- After the fix, two attempts at a full run were stopped by the daily limit at intent 1 with nothing recorded. The full run is `final-3` below.
- A partial run at e19ad97 (`after-picks`, 26 intents, also stopped by the daily limit) is not included.

Notes on the `final-3` run:
- It ran at abbf96f with a clean tree. abbf96f changes only docs and the `final-2` results, so the app code is 4b50dea, the deployed code. It ran on 27 December after the daily limit reset, in one go: 222 model requests, no reruns.
- #5 passed: after "order 10 paneer biryanis" Genie offered alternatives, added 10 of the one the user tapped, asked again above Rs 2,000, and ordered.
- #29 passed: the first real-model run of it since the fix in 052cff6.
- #18 failed again: for "make it two" with an empty cart, Genie replied "Your cart is empty. Please search for a dish first so I can add two portions for you." It's the right content, but the intent expects a question. #39, the same request in another city, passed. Not fixed.
- p50 latency is 4.6 s, against 3.0 to 3.2 s in the earlier runs, with p95 about the same. The prompt and token counts barely changed, so this is most likely the API on the day. It is not investigated.

Notes on the `final-4` run:
- It ran at e05440e with a clean tree, on 27 December: 219 model requests, no reruns. e05440e is the deployed code. It requires a delivery address at sign-up, lets the user change the default budget in chat, and shows the tool trace in plain words. The eval token, the prompt and the MCP tools are unchanged, so eval users see the same Genie as in `final-3`.
- All three failures are "make it two" with an empty cart (#11 Pune, #18 Chennai, #32 Mumbai). Genie said the cart is empty and asked the user to pick a dish, without a question mark: "Your cart is currently empty. Please tell me what food you would like to order." #39, the same request, passed.
- The input was the same as in `final-3`: 7,391 prompt tokens on each of those turns in both runs. So the difference is the model's output on identical input, not the code. Across all recorded runs, "make it two" has failed 5 times in 27 attempts, 3 of them in this run. It is not fixed.
- Every order, refusal, high-value and injection intent passed, #5 and #29 among them.

Rerun of #11, #18 and #32 after the fix (`final-4-empty-edit`, at 8be9ed4, clean tree):
- 8be9ed4 makes a cart edit that names no dish ("make it two") and leaves the cart empty always end with a question, added in code when the model's reply has none.
- Only these 3 intents were rerun, so it is not a column: the full-run result stays `final-4`'s 37 of 40.
- 3 of 3 passed, with 0 violations, 6 model requests and a p50 of 7.7 s a turn.
- In #32 the model again replied without a question ("please search for a dish first and pick one before making it two"), and code added "What would you like to order?". In #11 and #18 the model asked on its own.

