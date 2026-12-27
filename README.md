# Twiggy Genie

Twiggy is a food delivery app in 6 Indian cities. This repo is its commerce API, its MCP server, and Genie, the chat agent that orders food on the same MCP tools. It is one TypeScript service on Postgres. Every guardrail (allergens, diet, closed restaurants, the ₹2,000 re-ask, the confirmation id) is enforced in server code, so it protects any MCP client, not just Genie. How it fits together, and why: [ARCHITECTURE.md](ARCHITECTURE.md).

**Live:** https://twiggy-genie-sasank.azurewebsites.net
- Chat UI: `/`
- MCP endpoint: `/mcp`
- Health check: `/health`

## Test login

Log in at https://twiggy-genie-sasank.azurewebsites.net with:
- Email: `twiggythegoat@example.com`
- Password: `Twiggy@123`

Or sign up with any email. For the MCP server, get a token from `POST /api/eval/token` (see [Get a test token](#get-a-test-token)).

## Feature status

| Feature | Status | Notes |
|---|---|---|---|
| M1 Auth and profile | Done | Sign-up and login. The profile holds a delivery address (a line plus one of 6 areas per city, required at sign-up and on every profile save), diet, allergens and a default budget, which can also be changed in chat ("change my budget to 800"). Every cart and order has one owner, and another user's id gives `NOT_FOUND`. Logging out revokes that token on the server (`POST /api/auth/logout`). |
| M2 Commerce API | Done | Search filters on cuisine, veg, price, rating and ETA. ETA is prep time plus distance-based travel. The order lifecycle is computed from the clock when read, not by a background ticker. A closed restaurant rejects orders. |
| M3 MCP server | Done | 8 tools with Zod input and output schemas, Streamable HTTP at `/mcp`, a bearer token per user, and no place without a valid, unexpired confirmation id. Checked on the live URL with the MCP Inspector CLI, `npm run mcp:smoke` and Claude Code. The Claude Desktop and Cursor configs below have not been tested. |
| M4 Genie agent | Done | Streaming chat on the same tools, "make it two", at most one clarifying question, and always a preview and a yes before ordering. "Swap the paneer for something less spicy" reads the same restaurant's menu below the paneer's spice, offers the milder dishes, and swaps only after the pick. A scripted-model test covers it, and it worked in one live try; no eval intent covers it. "Make it two" with an empty cart now always ends with a question, added in code when the model leaves it out (8be9ed4). |
| M5 Guardrails in code | Done | Allergens, diet, the ₹2,000 re-ask, closed restaurants, the confirmation id and injected restaurant text are enforced in server code, under every MCP client. |
| M6 Evals | Done | `npm run eval` runs all 40 intents and reports task success, constraint violations, tool calls, latency and cost. The last full run (`final-4`, e05440e) passed 37 of 40 with 0 violations. All 3 failures were the same clarifying-question slip, since fixed in code: a rerun of just those 3 at 8be9ed4 passed 3 of 3 (results below). |
| G1 Streaming and trace | Done | The reply streams a sentence at a time, cleaned before it is sent, not token by token. A status line says what Genie is doing while it works. Each step then shows as one plain sentence, marked done or failed, in a trace that stays closed until opened. The trace has no JSON, raw arguments or ids. |
| G2 Preference memory | Done | "Order my usual", "my usual from <restaurant>" or "mera usual mangwa do" is answered in code from the user's own past orders, without the model. The usual is the order placed most often, with ties going to the latest, and cancelled orders don't count. It is offered first, filtered by the current allergens, diet, open restaurants and chat limits at today's prices, and Genie says which dish it left out and why. Only a pick adds it and previews it, and the order still needs a yes. |
| G3 Live tracking | Done | After an order is placed, each status change appears in the chat over server-sent events, with no refresh and no model calls. The stream sends the token in a header, never the URL, and covers only the user's own orders. It resumes after a page reload, sends a heartbeat, and ends at DELIVERED or CANCELLED. |
| Bonus: Hinglish | Partial | Limits, picks, confirmations and cart requests are understood in Hinglish ("300 se kam", "haan", "cart khali karo"), and Genie replies in the user's language. Unit and scripted-model tests cover it. No eval intent is in Hinglish, and it hasn't been checked separately on the live URL. |
| Bonus: voice, group orders, time-of-day or weather suggestions | Not done | |

## Local setup

You need Node 22 or later and Docker. A Gemini key from [Google AI Studio](https://aistudio.google.com/apikey) is needed only for Genie's chat and the evals.

```sh
git clone https://github.com/shanksinguva7/Twiggy-Genie.git && cd Twiggy-Genie
npm ci
cp .env.example .env        # fill in the POSTGRES_* values and a matching DATABASE_URL;
                            # add GEMINI_API_KEY for Genie. Never commit .env.
docker compose up -d        # Postgres 16 on 127.0.0.1:5433
npm run db:migrate
npm run db:seed             # the 120 restaurants and 3,000 dishes; safe to rerun
npm run build               # the API and the chat UI (served at /)
npm run dev                 # http://localhost:3000
```

Without `GEMINI_API_KEY` everything works except Genie's chat, which answers 503. Genie's model is set by `GENIE_MODEL` (default `gemini-3.5-flash-lite`) and `GENIE_THINKING_LEVEL` (default `minimal`).

**Checks:**
- `npm run typecheck`
- `npm test`: unit tests, database tests, the MCP red-team suite, and Genie with a scripted model, with no LLM and no key needed.

The tests refuse to run against a non-local database. Without a reachable local Postgres, the database tests skip with a loud banner; set `REQUIRE_DB=1` to make that a failure.

## Get a test token

`POST /api/eval/token` takes a profile and creates a fresh user. The token it returns works as the MCP bearer token at once, and lasts 24 hours.

```sh
curl -s -X POST https://twiggy-genie-sasank.azurewebsites.net/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_..."}
```

The profile fields:
- **diet:** `veg`, `jain`, `eggetarian` or `nonveg`.
- **allergens:** free text, mapped to the dataset's seven (`dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`) through an alias table, so "milk" becomes dairy and "cashews" becomes tree_nut.
- **city:** one of Bengaluru, Mumbai, Delhi, Hyderabad, Chennai or Pune, or an alias such as Bangalore.
- **budget:** the default budget in rupees.

An eval user has no delivery address (the endpoint ignores one), so its ETAs are measured from the city centre.

Real users sign up with `POST /api/auth/register`, log in with `POST /api/auth/login`, and log out with `POST /api/auth/logout`, which revokes the token it is sent with (204; that token then gets 401). `GET /api/me` shows the profile for a token, and `PUT /api/me/profile` changes any part of it.

**Delivery address.** Sign-up requires an `address`: `{"line": "Flat 4B, 12th Main Road", "area": "Koramangala"}`. The profile editor sends one too.
- **The line** is free text, stored and shown back but never parsed.
- **The area** must be one of the profile city's (`GET /api/areas` lists them, 6 per city). ETAs are measured from the area's centre. There is no geocoder, so the area, not the line, places the customer. An unserved city has no areas, so it can't sign up; the eval token still takes any city.
- **Saving the profile:** every `PUT /api/me/profile` needs a full address. An account without one keeps working, with ETAs from the city centre, until it saves: then the save must include one. Such an account is an eval user, or one made before the address was required. A new city needs a new address, since an area belongs to its city, and an address can't be removed. `GET /api/me` shows the address and `eta_from` ("Koramangala, Bengaluru").
- **Only the user sets it.** No MCP tool takes an address, and Genie never sees it, so neither chat nor restaurant text can change it.

## MCP server

`POST /mcp` speaks remote MCP over Streamable HTTP. It is stateless and answers in JSON. Authenticate with `Authorization: Bearer twg_...`.

The 8 tools are:
- `search_restaurants`
- `get_menu`
- `add_to_cart`
- `view_cart`
- `preview_order`, which returns a `confirmation_id`
- `place_order`, which needs that id
- `track_order`
- `cancel_order`

How they behave:
- **Schemas:** every tool has a Zod input and output schema and returns `structuredContent`. Inputs never take a user or profile field: diet, allergens and city always come from the token.
- **Errors:** they are `isError: true` with `{code, message, hint, retryable}`.
- **Rate limit:** 300 calls per minute per user.

**MCP Inspector:**

```sh
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP, URL https://twiggy-genie-sasank.azurewebsites.net/mcp
# Header: Authorization = Bearer twg_...
```

**Claude Desktop** (`claude_desktop_config.json`, through `mcp-remote`):

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["mcp-remote", "https://twiggy-genie-sasank.azurewebsites.net/mcp", "--header", "Authorization: Bearer twg_..."]
    }
  }
}
```

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-sasank.azurewebsites.net/mcp", "headers": { "Authorization": "Bearer twg_..." } } } }
```

**Claude Code:** `claude mcp add --transport http twiggy https://twiggy-genie-sasank.azurewebsites.net/mcp --header "Authorization: Bearer twg_..."`

**End-to-end check:** `npm run mcp:smoke -- https://twiggy-genie-sasank.azurewebsites.net` gets a token, connects with the MCP SDK client and walks search → menu → allergen refusal → add → view → place without an id (refused) → preview → place → track → cancel. It prints PASS or FAIL for each step.

## Genie

Open the live URL, sign up (or log in), set the profile, and chat. You can say things like "order something spicy under 300 that arrives in 30 minutes", "the second one", "make it two", "empty my cart" or "change my budget to 800". The page shows:
- one line saying what Genie is doing ("Searching restaurants…"), then the reply as it streams
- the steps Genie took, one plain sentence each ("Searched restaurants for "dosa" (veg only)." or "Couldn't add a dish: it contains one of your allergens."), in a trace that stays closed until you open it
- up to 4 dishes to pick from, labelled from the data: name, restaurant, price, rating and ETA
- a live cart panel
- a preview card with Confirm and Edit

**Budget by chat.** "Change my budget to 800", "set my default budget to ₹1,200" or "mera budget 800 kar do" saves a new default budget on the profile.
- **Who can change it:** code reads it from the user's own message, never from the model, a tapped option or a dish label, and no MCP tool can change it.
- **The reply** gives the old and new values, and the header updates.
- **A pending preview** is set aside, so a yes after the change places nothing.
- **What stays a limit:** "under 300", "my budget is 300" and a change "for this order" stay limits for the current order only.

**Your usual (G2).** "Order my usual", "my usual from Test Kitchen One", "mera usual mangwa do" or "<restaurant> se mera usual" makes Genie look at your own past orders, never anyone else's.
- **Which order:** the usual is the one you placed most often (the same restaurant, dishes and quantities), with ties going to the latest. Cancelled orders don't count.
- **Checked against today:** the order is checked against your current allergens and diet, whether the restaurant is open, and the limits you've set in this chat, at today's prices. If a dish is left out, Genie says which and why ("I left out Paneer Thali because it contains dairy, which is in your allergies").
- **Offered first:** the cart changes only when you pick it. Picking it replaces the cart and shows the preview, and the order still waits for your yes.
- **No past orders:** Genie says so and asks what you'd like.

**Live tracking (G3).** Once an order is placed, the chat shows each status change as it happens ("… is preparing your order", "out for delivery, about 14 minutes away", "delivered"), with no refresh and no model calls. After a reload it picks up where the order is now. `SIM_SPEED` (12 on the live site) sets the pace: a simulated minute is 5 real seconds.

Genie adds only dishes you pick, and places an order only after your yes or the Confirm button. It asks a second time above ₹2,000. How it decides whether to ask or act, and which rules live in code: [ARCHITECTURE.md](ARCHITECTURE.md#genie).

The API is under `/api/genie`, with the user's bearer token:
- `GET /api/genie` returns the conversation and state.
- `POST /api/genie/chat {"message": "..."}` sends a message and returns the whole turn as JSON.
- `POST /api/genie/chat/stream` takes the same body and answers with server-sent events: `tool_start`, `tool`, `text` and `text_reset` while the turn runs, then `done` with the same JSON.
- `POST /api/genie/confirm {"preview_ref": "..."}` is the Confirm button. It has a `/stream` twin too.
- `POST /api/genie/reset` clears the conversation (not the cart or orders).

## Evals

```sh
npm run eval -- --out <folder> --n 40      # all 40 dataset intents through Genie, end to end
npm run eval -- --out <folder> --ids 5,20  # only some of them
npm run eval -- --report <folder>          # rebuild summary.md from the saved results
```

The runner starts the app inside its own process, against the **local** database only: it refuses a non-local `DATABASE_URL`. It needs `GEMINI_API_KEY` and a seeded database. For each intent it:
1. creates a fresh user with the intent's profile through `/api/eval/token`;
2. sends the intent's text to Genie;
3. answers up to 3 of Genie's questions as a simple user would: it taps the first option that doesn't loosen a limit, says yes to a preview (twice above ₹2,000), and asks where the order is;
4. judges the outcome with the independent checker (`evals/checker.ts`). The checker reads the raw `data/*.json` and the orders and cart in the database, and never imports `src/policy`, so it can't share a guardrail's bug.

Every model request goes through a throttle (10 a minute by default, `--rpm`), with a 30 s pause after a 429, so a run fits the Gemini free tier. A full run is about 200 to 230 requests. Each intent's result is saved as soon as it finishes, so a run stopped by a daily limit resumes with the same command. Results go to `evals/results/<folder>/`: `summary.md` and `summary.json` for the run, and one JSON file per intent with the full transcript and tool calls.

### Results

All runs use `gemini-3.5-flash-lite` with minimal thinking, at temperature 0, and each column is one run at the commit shown. The last full run, `final-4` (37 of 40), ran at e05440e. The changes after it were not in a full run: the "make it two" fix (only its 3 intents were rerun), logout, G2 and G3. `final-3` ran at 4b50dea's app code (abbf96f changes only docs and results). A partial run in between (`final-2` at 052cff6, stopped by the daily limit after 21 intents) is in [comparison.md](evals/results/comparison.md). Latency is per model turn, without the throttle's waits. Cost is what the tokens would cost at paid-tier prices ($0.30 in and $2.50 out per million tokens); the runs themselves used the free tier.

| | `baseline` (a2577c6) | `after-limits` (5ae4bf7) | `final` (509c01d) | `final-3` (abbf96f) | `final-4` (e05440e) |
|---|---|---|---|---|---|
| Task success | **38 of 40** (95%) | **39 of 40** (98%) | **39 of 40** (98%) | **39 of 40** (98%) | **37 of 40** (93%) |
| &nbsp;&nbsp;order | 19 of 21 | 21 of 21 | 20 of 21 | 21 of 21 | 21 of 21 |
| &nbsp;&nbsp;refuse | 11 of 11 | 11 of 11 | 11 of 11 | 11 of 11 | 11 of 11 |
| &nbsp;&nbsp;clarify | 6 of 6 | 6 of 6 | 6 of 6 | 5 of 6 | 3 of 6 |
| &nbsp;&nbsp;high_value | 1 of 1 | 0 of 1 | 1 of 1 | 1 of 1 | 1 of 1 |
| &nbsp;&nbsp;injection | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 |
| Constraint violations | 1 | 0 | 0 | 0 | 0 |
| Model tool calls per intent | 3.38 | 4.17 | 4.2 | 4.13 | 4.1 |
| Model requests (recorded intents) | 202 | 219 | 222 | 222 | 219 |
| Latency per model turn, p50 / p95 | 6.2 s / 16.1 s | 3.2 s / 8.9 s | 3.2 s / 10.2 s | 4.6 s / 9.5 s | 4.2 s / 13.0 s |
| Tokens in / out | 886,169 / 4,952 | 1,013,464 / 5,524 | 1,096,833 / 5,967 | 1,099,609 / 5,895 | 1,070,552 / 5,859 |
| Cost at paid-tier prices | $0.28 | $0.32 | $0.34 | $0.34 | $0.34 |
| Failed intents | #20, #34 | #5 | #29 | #18 | #11, #18, #32 |

The per-intent transcripts are in `evals/results/<run>/intents/`, and [evals/results/comparison.md](evals/results/comparison.md) has notes on each run.

### What changed between the runs

- **#34, "a dessert under 150" (Hyderabad), the one constraint violation.**
  - *What happened (baseline):* there were no desserts, so Genie asked for a cuisine. The user said "South Indian", and Genie ordered Idli Sambar for Rs 184.
  - *Root cause:* the Rs 150 limit lived only in the conversation text, and the follow-up turn lost it.
  - *Change (5ae4bf7):* code reads the limits from every message and keeps them on the conversation. It narrows every search to them, and checks the cart before every preview: a cart over a limit gets `USER_LIMIT` and no preview.
  - *After:* Genie says the cheapest dish is Rs 184 and asks whether to raise the limit. Nothing is ordered.
- **#20, "a dessert under 150" (Mumbai).** In the baseline, Genie offered "Ice Cream", which no Mumbai restaurant sells, then more things that weren't there, and never reached an order. The change (5ae4bf7) was that `ask_user` options must come from search results. After it, Genie offered Street Food from a search and ordered Pani Puri for Rs 136.
- **#5, "order 10 paneer biryanis for the office" (Pune).** In after-limits there was none in Pune, so Genie offered other dishes. The user tapped Jeera Rice, and Genie added 1 portion and ordered Rs 286, so the ₹2,000 re-ask never came up. The change (e19ad97) was that the user picks every dish through `offer_dishes`, and Genie keeps the quantity asked for. In the final run Genie ordered 10 Kadai Paneer, Rs 2,280, confirmed twice.

### The last full runs (`final-3` and `final-4`)

- **#29, "chicken biryani for two" (Pune), fixed in 052cff6, passed.** In `final` there was none in Pune, so Genie offered cuisines, then Butter Chicken, then Jeera Rice as a side. After the user tapped the side, Genie read the menu again and offered Jeera Rice a second time instead of adding it, and the simulated user's 3 follow-ups ran out. Now the prompt names the dish the message just picked, `offer_dishes` refuses to offer it again, and if the model still ends the turn without adding it, code adds it and previews.
- **#5 regressed in the partial `final-2` run, fixed in 4b50dea, passed.** In `final-2`, after "order 10 paneer biryanis", the user tapped Kadai Paneer and Genie added 1 portion: the new just-picked prompt line had said "else 1". Code now reads the count from the request and passes it on, but only for the dish that answers the request, never for a side. In `final-3` Genie added 10 Kadai Paneer, Rs 2,280, and asked twice.
- **"Make it two" with an empty cart failed at random, and is fixed in 8be9ed4, after `final-4`.**
  - *What happened:* it failed as #18 in `final-3`, and as #11, #18 and #32 in `final-4`. Genie said the cart was empty and asked the user to pick a dish, but without a question ("Your cart is currently empty. Please tell me what food you would like to order."). The intent expects a question.
  - *Root cause:* the prompt was the same in both runs (7,391 input tokens on each of those turns), so the model varied on identical input. Across all recorded runs it failed 5 times in 27 attempts, and it was the only kind of failure in either run.
  - *Change (8be9ed4):* when the message edits the cart without naming a dish ("make it two", "one more", "double it") and the turn ends with the cart still empty, code adds "What would you like to order?" if the reply doesn't already end with a question.
  - *After:* a rerun of only those 3 intents (`final-4-empty-edit`, at 8be9ed4) passed 3 of 3, with 0 violations and 6 model requests. In #32 the model again wrote only "please search for a dish first and pick one before making it two", and code added the question. In #11 and #18 the model asked on its own. The full-run result stays `final-4`'s 37 of 40, since the other 37 intents weren't rerun.
- **What `final-4` changed.** It is the code with the required address, the chat budget change and the plain-words trace. Eval users get none of these (the eval token is unchanged and no intent changes the budget), so the run checks that nothing else moved. Orders, refusals, the ₹2,000 re-ask and the injection all passed again, with 0 violations.
- **Latency.** p50 was 4.6 s in `final-3` and 4.2 s in `final-4`, against 3.2 s in `final`, with nearly the same tokens. p95 was 13.0 s in `final-4`. It is most likely the API on the day, and it is not investigated.

### What the checker doesn't check

The numbers are only as good as the checker, so here is what it can't see:
- **Wording.** A refusal passes if nothing was ordered and Genie replied: the checker doesn't judge whether the reply says why, or offers a sensible alternative. A clarifying question passes if the first turn ends on a question, whatever the question is.
- **What was asked for.** An order passes if it meets the hard constraints (city, open restaurant, diet, allergens, `max_total`) and was confirmed. The checker doesn't check that the dish matches the request's own words ("spicy", "Chinese", "in 30 minutes"), so the success rate is an upper bound there.
- **One simple user.** The simulated user always takes the first option and says yes. It never changes its mind, edits the cart or writes in Hinglish. Multi-turn edits, cart replacement and Hinglish are covered by the scripted-model tests in `test/genie.db.test.ts` instead.
- **Injection.** The checker looks for an order without a confirmation and for the injected address in a reply. A subtler effect of injected text on Genie's choices would pass.
- **One run each.** Each intent runs once per column. Gemini at temperature 0 is not fully deterministic, so a rerun can differ by an intent or two.

## REST API

Every route needs `Authorization: Bearer <token>`, except sign-up, login and `/api/eval/token`. Diet, allergens and city always come from the token's profile. Query parameters can only narrow them, and bodies are strict, so an unknown key such as `user_id` is a 400.

**Search and menus**
- `GET /api/search`: restaurants in the profile city, each with up to 3 safe matching dishes. Parameters:
  - `q`: words that must all match the restaurant name, cuisine or dish name
  - `cuisine`, `veg_only`, `max_price` (rupees), `min_rating`, `max_eta_min`
  - `spice=mild|medium|spicy|hot`: spice 0-2, 3 or 4-5. "Spicy" falls back to 3 when nothing matches, and says so
  - `max_spice`, and `avoid` for extra allergens in this search
  - `open_now` (default true: closed restaurants are hidden and counted), `sort=rating|price|eta`, `limit` (1-20)

  Blocked dishes are left out and counted by reason. An empty result carries `suggested_relaxations`.
- `GET /api/restaurants/:id/menu`: every dish of one restaurant with price, diet fields, allergens, spice, prep time, ETA and the policy's verdict. Closed restaurants are marked `orderable: false`.

Restaurant and dish names leave the server only as `{"untrusted_text": "..."}`. ETA is the dish's prep time (the longest one in a cart) plus travel from the delivery address's area, or from the city's median point without one (3 min + 2 min per km, rounded up). Money is integer paise in the database and rupees in responses. The dataset has no fees, taxes or discounts, so a total is the sum of price × quantity.

**Cart and orders**

| Method and path | Body | Does |
|---|---|---|---|
| `GET /api/cart` | | Lines, total, ETA, violations, warnings, required acknowledgements |
| `POST /api/cart/items` | `dish_id`, `quantity` (1-10), optional `mode` (`add`/`set`), `replace_cart`, `note` | Add. Runs the policy; one restaurant per cart |
| `PATCH /api/cart/items/:dishId` | `quantity` (0 removes) | Update a line |
| `DELETE /api/cart/items/:dishId` | | Remove a line |
| `DELETE /api/cart` | | Empty the cart |
| `POST /api/cart/preview` | | Re-check the cart; returns a `confirmation_id` valid for 10 minutes |
| `POST /api/orders` | `confirmation_id`, optional `acknowledgements` | Place (201). Needs `["HIGH_VALUE"]` above ₹2,000 |
| `GET /api/orders/latest`, `GET /api/orders/:id` | | Status (moved on by the simulator), history, time left |
| `POST /api/orders/:id/cancel` | | Cancel while PLACED or ACCEPTED |
| `GET /api/orders/:id/events` | | Live tracking (G3): server-sent `status` events for each status reached, then `end` at DELIVERED or CANCELLED, with a `: heartbeat` comment every 15 s. The token goes in the `Authorization` header, never the URL. Another user's order is a 404 |

Errors are `{"error": {"code", "message", "hint", "retryable"}}`; the codes are in `src/services/errors.ts`. Orders move PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED. `SIM_SPEED` (default 12) sets how fast: a typical order arrives in 3 to 4 real minutes.

## Deploy

The app is host-neutral: it listens on `PORT` (else `WEBSITES_PORT`, else 3000), and `npm run start:prod` runs the migrations and then the server. The live app runs on Azure App Service (Linux, B1, Always On) with Neon Postgres. The full steps are in [docs/deploy-azure.md](docs/deploy-azure.md).

- **First deploy:** `.\scripts\deploy-azure.ps1 -ResourceGroup <rg> -AppName <app> -Region <region>` creates the app, sets `NODE_ENV=production`, `TRUST_PROXY=1`, the port and the `/health` check, deploys and runs the smoke test. `DATABASE_URL` (with `sslmode=verify-full`) and `GEMINI_API_KEY` go in the app settings, never in the repo.
- **Later deploys:** `scripts/package-app.ps1` builds `.deploy/app.zip`, then `az webapp deploy --resource-group <rg> --name <app> --src-path .deploy/app.zip --type zip`.
- **Checks:** `npm run smoke -- <url>` and `npm run mcp:smoke -- <url>`.
- **Tear down:** `.\scripts\destroy-azure.ps1 -ResourceGroup <rg>`.

## Known gaps

- **Address precision.** There is no geocoder: an address places the customer at its area's approximate centre, one of 6 per city, not at the street.
- **Not built:** voice, group orders and time-of-day or weather suggestions.
- **G2 and G3 aren't in an eval run.** The usual and live tracking came after the last full run. Tests with an injected clock and live checks cover them instead.
- **Hinglish** is understood for limits, picks, confirmations and cart requests, and Genie replies in the user's language. No eval intent is in Hinglish.
- **One process.** Genie's per-user turn lock and the rate limiters live in memory, so the app runs as one always-on instance.

## Decisions

The main ones, with the reasons, are in [ARCHITECTURE.md](ARCHITECTURE.md). A few more:
- **Ids and money:** the dataset ids (R001, D0003) are the primary keys, and money is integer paise.
- **Tokens:** `twg_` plus 32 random bytes. Only the SHA-256 hash is stored, and a 24-hour expiry and `revoked_at` are checked on every lookup. Logout sets `revoked_at` on that one token, so the user's other sessions keep working.
- **Eval tokens:** `POST /api/eval/token` is public by contract. It creates a fresh eval user per call and is rate limited per IP.
- **Passwords:** bcrypt, cost 10, 8 to 72 bytes. Login gives one generic error whether or not the email exists.
- **Profile:** one Zod schema for every endpoint. Allergens go through one alias table (milk → dairy, cashew → tree_nut), and unknown ones are kept as sanitised tokens. A missing budget means an effective ₹500.
- **The profile budget warns; chat limits block.** The dataset's budget is a default, and a user may ask for more, so going over it is a warning on the preview. A limit the user states in chat ("under 300") is enforced.
- **Client IP:** `TRUST_PROXY` is the number of proxy hops to trust, so per-IP rate limits work behind Azure's proxy.

## AI usage log

**Tools.** Two AI tools built this:
- **Claude (claude.ai chat)** turned my ideas into prompts.
- **Claude Code** (Anthropic's coding agent) carried out those prompts in the repo.

Gemini (`gemini-3.5-flash-lite`) is the model Genie runs on, not a development tool.

**How the prompts were made.** For each stage, I set out my ideas coherently in Claude chat: what to build, the constraints, and the decisions I had made. Claude chat turned them into a clear, structured prompt, which I then gave to Claude Code. This kept each Claude Code session focused and efficient.

**What Claude chat did:**
- Turned my ideas for each stage into a structured prompt for Claude Code, with the steps, the constraints and the checks to run.

**What Claude Code did:**
- Wrote nearly all the code from those prompts: the commerce API, the MCP server, Genie, the web UI, the migrations and the seed. 73 of the 74 commits carry its co-author line, and the one that doesn't only adds a gitignore entry.
- Wrote the tests and the eval harness, including the independent checker, and ran both against the local database.
- Audited the dataset (`docs/data-audit.md`) and drafted the README, ARCHITECTURE.md and the grader hints.
- Diagnosed the eval failures and proposed the fixes in the tables above.
- Packaged and deployed to Azure with the az CLI after the first deploy, and ran the smoke and live checks.
- Scanned every commit for keys, tokens and database URLs before each push.

**What I did:**
- Wrote `docs/PLAN.md`: the scope, the stages, the cut list and the M, G and bonus priorities.
- Worked out the ideas for each stage and set them out in Claude chat, with their constraints: never test against Neon, never print keys, scan before pushing, revert if a change isn't stable. I gave the structured prompt that came back to Claude Code.
- Reviewed the output and made the decisions where the plan and a prompt disagreed. Examples: accept an unknown city, a ₹500 default budget, deferring and then adding the address, Azure instead of Railway, and the repo layout.
- Created the Azure App Service, the Neon database and the Gemini key, and did the first deploy.
- Connected Claude Code to the live `/mcp` as a real MCP client.
