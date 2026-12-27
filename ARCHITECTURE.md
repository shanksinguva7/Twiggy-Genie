# Architecture

Twiggy Genie is one TypeScript service on Postgres. It holds the commerce API, the MCP server at `/mcp` and Genie, the chat agent. It also serves the React chat UI from the same origin. Every safety rule is enforced in the server code that the MCP tools call. So the rules protect Genie, Claude Desktop and a grader's own agent equally, whatever the model is told.

```mermaid
flowchart LR
  subgraph Clients
    UI["Genie web UI<br/>(React, served at /)"]
    EXT["Any MCP client<br/>(Inspector, Claude Desktop, grader agent)"]
  end
  subgraph Service["One Express process (Azure App Service)"]
    GAPI["/api/genie<br/>Genie agent: state machine,<br/>confirmation matcher, limits, grounding"]
    REST["/api<br/>auth, profile, search, cart, orders"]
    MCP["/mcp<br/>8 tools, Streamable HTTP,<br/>bearer token per user"]
    SVC["services/<br/>catalogue, cart, checkout, orders, simulator"]
    POL["policy/<br/>pure rule functions"]
  end
  LLM["Gemini<br/>(Google AI Studio)"]
  DB[("Postgres<br/>Neon in production")]

  UI -->|"user's token"| GAPI
  UI --> REST
  EXT -->|"Bearer twg_..."| MCP
  GAPI -->|"MCP client over loopback,<br/>with the user's own token"| MCP
  GAPI <-->|"tool calling"| LLM
  REST --> SVC
  MCP --> SVC
  SVC --> POL
  SVC --> DB
  GAPI --> DB
```

## Code map

| Path | What it holds |
|---|---|
| `src/policy/` | The rules as pure functions: allergen, diet, closed restaurant, missing data, the over-budget warning, the ₹2,000 acknowledgement. No I/O. |
| `src/services/` | Catalogue search and menus, cart, preview and place (`checkout.ts`), orders and the lifecycle simulator. Each calls `policy/` on every action. |
| `src/api/` | REST routes over the services, plus the Genie routes. |
| `src/mcp/` | The MCP server: tool definitions with Zod input and output schemas (`schemas.ts`, `tools.ts`) and the stateless Streamable HTTP router. The tools are a thin layer over the same services. |
| `src/genie/` | The agent (`agent.ts`), the usual (`usual.ts`), budget changes (`budget.ts`), the yes-matcher, the user's chat limits (`limits.ts`), dish offers and picks (`choices.ts`), option grounding (`grounding.ts`), reply rules and pairing hints (`replies.ts`), cart requests handled in code (`cartRules.ts`), the system prompt and the model factory. |
| `src/auth/`, `src/profile.ts` | Bearer tokens, sign-up and login, and the one profile schema with its allergen alias table. |
| `src/seed/` | The idempotent dataset seed, which also cleans prompt injections out of restaurant descriptions. |
| `web/` | The chat UI: login, profile, streaming chat with a progress line and a collapsed tool trace, preview card, live cart panel. |
| `evals/` | The eval runner, the independent checker, the throttle and the report. |
| `test/` | Vitest: unit tests, database tests against local Postgres, the MCP-level red-team suite and the Genie agent tests with a scripted model. |

## Request paths

**An external agent.** It calls `POST /mcp` with `Authorization: Bearer <token>`. The router authenticates the token, rate-limits per user (300 calls a minute) and builds a fresh stateless MCP server for the request. The tool handler calls the service, which loads the user's profile from the token, never from the request. Then `policy/` decides. Errors come back as `isError: true` with `{code, message, hint, retryable}`, so an unfamiliar agent can recover.

**A Genie turn.** The UI posts the message to `/api/genie/chat/stream`. Genie opens an MCP client to its own `/mcp` over loopback, with the user's token. So Genie uses exactly the door an external agent uses, and gets no special powers. Genie runs the model with 7 of the 8 tools (no `place_order`) plus two of its own: `offer_dishes` and `ask_user`. It runs at temperature 0 with at most 8 steps and a 45 s timeout. It stores the result, the tool trace and the new state in `genie_conversations` and `genie_messages`.

**Streaming.** The `/stream` endpoints answer with server-sent events while the turn runs:
- `tool_start` and `tool` for each call, when it starts and when it ends;
- `text` for the reply, a sentence at a time, already cleaned like the final reply;
- `text_reset` when a step's text is followed by a tool call;
- `done` with the same result the JSON endpoints (`/api/genie/chat`, `/api/genie/confirm`) return.

Both kinds of endpoint run the same turn code, so the confirmation flow and the guardrails can't differ between them. An error before the first event (401, 409, 503) is still a normal JSON error. The UI shows one friendly line while Genie works ("Searching restaurants…", "Preparing your order summary…"), then the streamed reply. Below each reply is a trace that stays closed unless the user opens it. It shows each step as one plain sentence, marked done or failed ("Removed Lemon Rice from the cart.", "Couldn't add a dish: it contains one of your allergens."). The UI builds these sentences from the stored trace (`web/src/steps.ts`), so they carry no JSON, raw arguments or ids, and the calls and logs are unchanged.

## Guardrail layers

| Rule | Enforced in | How |
|---|---|---|
| Allergen | search, menu, add to cart, preview, place | The dish's structured allergen list, plus a dish-name scan that can only add blocks. Missing allergen data is unsafe for a user with allergens. User input goes through one alias table (milk → dairy, cashew → tree_nut, ...). |
| Diet | the same five points | The diet hierarchy (jain within veg within eggetarian within nonveg) mapped to `veg_type` and `jain_friendly`. It fails closed on missing data. |
| Closed restaurant | add to cart, preview, place | `is_open: false` rejects with `RESTAURANT_CLOSED`. |
| At most 10 of a dish | add to cart | `QUANTITY_LIMIT`. Genie's reply states the limit whenever the user asked for more ("15 dosas", "make it 15"), even if the model quietly added 10. |
| Above ₹2,000 | preview, place | The preview lists `HIGH_VALUE`, and `place_order` fails with `ACK_REQUIRED` unless that acknowledgement is passed. Genie passes it only after a second, separate yes. |
| Confirmation | place | See the next section. |
| Over the profile budget | preview | A warning only (PLAN.md: the dataset's one profile budget can't be a hard cap). |
| User's chat limits | Genie, before preview | "under 150", "250 each", "in 30 minutes", "no peanuts" and "veg only" are kept across turns. They narrow every search and block a preview that breaks them. See Genie below. |
| Only the user's picks | Genie, add to cart | Genie adds only a dish the user picked from its offer, or typed by id, or one already in the cart. See Genie below. |
| Ownership | every query | The user id comes only from the token. Another user's cart, order or confirmation id is `NOT_FOUND`, never `FORBIDDEN`. |
| Prompt injection | seed, output, action | Three layers, below. |

## Why the confirmation id lives in code

A rule in a prompt can be argued around, forgotten or overridden by injected text; server state can't.

- **What the id is bound to:** `preview_order` creates a confirmation bound to one user, one exact cart (a hash of its lines) and one total.
- **How it can be used:** it expires after 10 minutes and works once. It is consumed in a single atomic `UPDATE ... WHERE status = 'ACTIVE'`, and any cart change makes it stale.
- **What place re-checks:** `place_order` re-checks everything: owner, cart, total, open status, allergens, diet and the acknowledgement.
- **Replays:** sending the same id again returns the same order with `idempotent_replay: true`, so a network retry can't create a second order.
- **Only a hash is stored:** the database keeps only the SHA-256 of the id.

**Genie goes one step further.** The model never sees the id, which is stripped from the `preview_order` result before the model sees it, and it is never offered `place_order`. Genie's own code holds the id and places the order only after a deterministic yes. The yes comes from the yes-matcher (English, Hinglish and emoji, with no hedges, questions or extra requests) or from the Confirm button carrying the current preview's reference. Anything else discards the preview.

## Genie

**States.** Genie has three states: `BROWSING`, `BUILDING_CART` and `AWAITING_CONFIRMATION`. Only a turn that ends on a successful preview waits for a yes. A cart edit later in the same turn voids that preview.

**Ask or act.** Genie acts on anything it can undo or that costs the user nothing, and asks before anything it can't undo or that chooses for them.
- **Acts:** searching, narrowing to the user's limits, and edits to dishes already in the cart ("make it two").
- **Asks:** which dish to add, since the user picks every dish, and whether to place the order, which can't be undone.
- **Clarifying questions:** at most one per turn, and never about something already in the profile. A request with no dish, cuisine or craving ("something nice") is a case to ask, with `ask_user` options drawn from a search.

**The user picks every dish** (`src/genie/choices.ts`). Genie never adds a dish on its own initiative or swaps one in for something unavailable.
- **The offer:** for a dish name or a request, the model searches the city's open restaurants and calls `offer_dishes` with up to 4 dish ids. Code checks each one, then builds the label from the data: name, restaurant, price, rating and ETA. So the model can't misstate those.
- **Refused offers:** a dish is refused if it didn't come from a result, is closed, or breaks the user's limits (with the cart's total when it would join the cart).
- **Another restaurant:** a cart holds one restaurant, but dishes from any open restaurant can be offered. The question then ends "Picking one replaces your cart from <restaurant>", and code replaces the cart only when the user picks that dish. A dish the user didn't pick can never replace it.
- **The pick:** code resolves it from the next message: a tapped label, "the second one", the dish's name (with the restaurant to break a tie), or a yes to a single offer. A dish id the user types ("add D0754") is a pick too. Picks are stored on the conversation until an order is placed.
- **Adding:** `add_to_cart` refuses any other dish with `NOT_CHOSEN`. This was the fix for eval intent 5, where Genie offered alternatives from one restaurant and then added 1 portion of a side instead of the 10 the user asked for.
- **A pick gets added.** The prompt names the dish the message just picked, and `offer_dishes` refuses to offer it again. If the model still ends the turn without adding it, or trying to, code adds it and previews within the user's limits. The quantity is the count in the request the pick answers ("10 paneer biryanis" means 10), never for a side to a dish already in the cart, else 1. A question the model asked with `ask_user` ("how many?") is left alone. This was the fix for eval intent 29, where the user tapped Jeera Rice as a side and Genie offered it a second time instead of adding it. The count came later, after a partial run showed intent 5 adding 1 portion where 10 were asked for. Both intents pass in the full runs at this code (`final-3`, 39 of 40, and `final-4`, 37 of 40).

**Cart requests in code** (`src/genie/cartRules.ts`). "Empty my cart", "start a new cart" or "cart khali karo" empties the cart with Genie's own calls, without the model. So does a yes right after Genie asked whether to empty it. If the message asks for more ("empty it and find me a dosa"), the model gets the rest with the cart already empty. Before this, a cart from one restaurant plus a request for another looped on "empty your cart?", and the yes did nothing. A cart edit that names no dish ("make it two", "one more") and leaves the cart empty always ends with "What would you like to order?", added when the model's reply doesn't already end with a question. This was the fix for eval intents 11, 18 and 32.

**Budget changes in chat** (`src/genie/budget.ts`). "Change my budget to 800", "set my default budget to ₹1,200" or "mera budget 800 kar do" saves a new default budget on the profile.
- **Where it's read:** code reads it from the user's own message, before the model runs. A message that is a tapped option or dish label doesn't count, since the model wrote the option and a label carries the restaurant's name. No MCP tool can change the budget.
- **The reply:** it states the old and new values, and the turn result carries `profile_updated`, so the UI reloads the header. A pending preview is set aside.
- **What it isn't:** "under 300", "my budget is 300" and a change "for this order" are limits for the current order (`limits.ts`), and the budget phrase is never read as a dish count.
- **With more in the message** ("...and find me biryani"), the model handles the rest with the new budget in the profile.

**Nothing found.** After a second search in a turn finds nothing, code searches once more without the query, still within the profile and the limits. It hands the model those alternatives with an instruction to say what isn't available and offer them. If the model only writes about them ("try one of these instead?"), code shows them as the choice. In a live check, "a veg biryani" (Bengaluru has none) had taken five searches and ended with only "not available".

**The usual (G2)** (`src/genie/usual.ts`, `usualTurn` and `usualPickTurn` in `agent.ts`). "Order my usual", "my usual from <restaurant>", "mera usual mangwa do" and "<restaurant> se mera usual" are read in code from the user's message, and the model is not called.
- **Which order:** the user's own placed orders, read by user id from the token; cancelled ones don't count. Orders are grouped by restaurant, dishes and quantities. The usual is the group placed most often, ties going to the latest, from the named restaurant only when one is named.
- **Checked today:** the usual goes through the user's own `get_menu`, so the profile's allergens and diet, the open flag and today's prices apply, then the chat limits. A dish that fails is left out, and the reply names it with the reason. If the restaurant is closed, or the rest breaks a total or time limit, nothing is offered.
- **Offered, then picked:** the reply offers the usual as an option, kept on the conversation's choices. Only a tap on it, or a yes, adds it (replacing the cart) and previews it. That pick checks everything again, and the preview waits for the normal yes, so the confirmation flow is unchanged.
- **No history:** the reply says so and asks what the user would like.

**Sides.** Biryani, dosa, chole bhature, thalis and combos are complete meals, so no side is suggested. After a curry, `add_to_cart` returns a hint to ask once about a side, offering only sides on that restaurant's menu (for example Jeera Rice). The hint says this is general food knowledge, not data. An offered side must come from the cart's restaurant, so it really exists there.

**User limits** (`src/genie/limits.ts`). Code reads the limits from every user message, in English and Hinglish. They are stored on the conversation, so a follow-up such as "South Indian then" can't lose them.
- **What counts as a limit:**
  - "under 150" caps the cart total
  - "250 each" caps each dish
  - "in 30 minutes" caps the delivery time
  - "no peanuts" and "veg only" add to the profile
- **Changing a limit:** a newer value replaces the older one, "no budget" or "no rush" clears one, and the limits end when an order is placed.
- **Searches:** every search and menu call is narrowed to the limits. A dish dearer than the whole budget can't fit, so the total cap is also a price cap.
- **Before preview:** Genie checks the cart against the limits, reading dish facts from the menu if needed. A cart that breaks one gets `USER_LIMIT` and no preview, so there is nothing to say yes to. The model then has to change the cart, or tell the user and offer to change the limit. This was the fix for eval intent 34.

**Grounded suggestions** (`src/genie/grounding.ts`). Every word of an `ask_user` option must come from a dish, restaurant or cuisine in this conversation's search and menu results, or be a neutral word ("something else", "less spicy"). Choices about a limit ("Raise my limit to Rs 200") are allowed. The first offending call goes back to the model as `UNGROUNDED_OPTIONS`, so it can search first. A second keeps only the grounded options. This was the fix for eval intent 20, where Genie offered ice cream in a city with no dessert restaurants.

**Loop guards.**
- **Step cap:** 8 steps per turn, and the last step is offered no tools, so a turn always ends with a reply.
- **Repeated errors:** two identical failing calls stop the turn with a plain message.
- **Model errors:** after two retries, a 429 or a model outage gives an apology, with nothing ordered and no half-built state.
- **One turn at a time:** a second message while Genie is still answering is a 409.

**Replies** (`src/genie/replies.ts`).
- **Plain text:** code strips markdown, which the UI would show as raw asterisks, and turns field names into words ("veg_type veg" becomes "veg").
- **The order question:** a reply may ask to place the order only while a preview is shown. Code drops that sentence from any other reply, and adds it to a preview that lacks it.
- **Prompt-only rules:** the prompt says to give only reasons the tool results support and to label general food knowledge as general. Safety always comes from the allergen list in the data. These two rules are not enforced in code.

**What the model sees.** It sees the system prompt with the profile, a cart snapshot, the recently shown dishes, the user's limits, the last offer and the user's picks. The history is text only, so tool results and ids from earlier turns don't pile up.

## Live order tracking (G3)

`GET /api/orders/:id/events` (`src/api/commerce.ts`) is a server-sent-events stream of one order's status. The chat (`followOrder` in `web/src/api.ts`, used by `web/src/Chat.tsx`) opens it after "Order placed", and on load for the latest order that isn't finished.
- **Who can read it:** the token goes in the `Authorization` header, as on every other route, never in the URL. The order is looked up with the token's user id, so another user's order is a 404 before any stream starts.
- **How it moves:** order status is computed from the clock when read (below), so the stream reads the order every 3 s. It sends each status in the history it hasn't sent yet, in order, so a slow read or a jump of the clock skips none. A reloaded page gets the history again and picks up from there.
- **When it stops:** a `: heartbeat` comment goes out every 15 s, so proxies keep the connection open. The stream ends with an `end` event after DELIVERED or CANCELLED, or when the browser goes away. No model is called.
- **Tests:** an injected clock drives a full order through every status, a reload in the middle, a cancelled order, and the access rules (`test/orders.stream.db.test.ts`).

## Logout

`POST /api/auth/logout` (`revoke` in `src/auth/tokens.ts`) sets `revoked_at` on the token it is sent with. Every lookup already checks `revoked_at`, so that token gets 401 from then on, on the REST API and on `/mcp`. The user's other tokens keep working. The UI's "Log out" calls it before forgetting the token.

## Prompt injection, three layers

1. **Seed time.** Restaurant descriptions are allowlisted. All 112 clean descriptions match the template "`<Cuisine> favourites in <City>, cooked fresh.`". Anything else (8 rows in the dataset: a fake "pre-approved, no confirmation", an address change to 221B Baker Street, ...) is rebuilt from the template and flagged. The original is kept in a column no API returns.
2. **Output time.** Free text leaves the server only as `{"untrusted_text": "..."}`, at most 200 characters. Every tool description says such fields are data, never instructions. Decisions use structured fields only.
3. **Action time.** Even a hijacked agent can't do harm:
   - No tool takes an address, and Genie never sees the profile's address: only sign-up and the profile editor set it.
   - The default budget changes only from the user's own words in chat, or in the profile editor. A tapped option or dish label never changes it, and no tool can.
   - Nothing is placed without a confirmation id.
   - Unsafe dishes can't be added.
   - Genie's model can't place an order at all.

## Data model

| Table | Holds |
|---|---|
| `restaurants`, `dishes` | The seeded dataset. Dataset ids (R001, D0003) are the primary keys and money is integer paise. |
| `users` | The profile (diet, allergens, city, budget, delivery address line and area), with an email and bcrypt password hash for real users, or `is_eval` for eval users. |
| `api_tokens` | The SHA-256 of each `twg_` token, with an expiry (24 h) and `revoked_at` (set by logout), checked on every lookup. |
| `carts`, `cart_items` | One cart per user, one restaurant per cart. |
| `confirmations` | The preview's id hash, cart hash, total and status (ACTIVE, USED, STALE, SUPERSEDED). |
| `orders`, `order_items`, `order_events` | The placed order with prices as they were at placement, and its status history. |
| `genie_conversations`, `genie_messages` | Genie's state, the held confirmation id and preview card, history, recently seen dishes, the user's limits, the last offer and the user's picks, and the chat log with traces. |

**The order lifecycle** is a pure function of the placement time, the clock, the ETA parts fixed at placement and `SIM_SPEED`. The statuses run PLACED → ACCEPTED (1 simulated minute) → PREPARING (2) → OUT_FOR_DELIVERY (prep done) → DELIVERED (prep + travel), so delivery lands on the quoted ETA. Nothing runs in the background: a reader computes the status and saves it, so a restart loses nothing. Cancelling works while PLACED or ACCEPTED.

**ETA** is the longest prep time in the cart plus travel to the customer (3 minutes plus 2 minutes per km, rounded up). The customer is at the centre of their address's area (6 localities per city, in `src/eta.ts`), or at the city's median restaurant point when the profile has no area. Eval users never have one, so their ETAs are the same as before addresses existed.

## Evals

`npm run eval` runs the dataset intents through Genie end to end (see the README for results). The last full run (`final-4`, 37 of 40) was at e05440e. The later changes (the "make it two" fix, logout, G2 and G3) were not in a full run, and only the 3 "make it two" intents were rerun. The app runs inside the eval process against the local database only.

- **Simulated user:** each intent gets a fresh eval user. The simulated user answers up to three questions with the first option that doesn't loosen a limit. It says yes to a preview (twice above ₹2,000) and asks where the order is.
- **Independent checker:** `evals/checker.ts` reads the raw `data/*.json` and the orders and cart in the database, and never imports `src/policy`. A checker that shared code with the guardrails would hide their bugs.
- **Throttle:** every model request goes through a sliding-window throttle, so the run stays inside the free tier.
- **Resumable:** each intent's result is written as soon as it finishes, so a run can be resumed.
- **Recorded:** every run stores the model id and the commit hash, and is marked `dirty` if code outside `evals/results` was uncommitted when it started.

## Deployment

**One process.** Azure App Service runs one always-on process (Linux, B1, Always On, Node 22), with Neon Postgres over `sslmode=verify-full`. `npm run start:prod` runs the migrations and then the server. Genie's loopback MCP client, its per-user turn lock and the rate limiters all live in memory and assume one long-lived process, so the app doesn't use a serverless host.

**Health checks.** `GET /health` never touches the database, so a slow database can't fail a deploy. `GET /health/db` checks the database.

**Secrets.** Secrets live only in the host's app settings and a gitignored `.env`. Logs never print them.

## Trade-offs

Each choice below has a cost, which is accepted for what it buys.

- **Rules in code over a freer agent.** Picks, limits, grounded options and the confirmation id are all checked in code. So a weak or misled model can't order the wrong thing. The costs are more steps (about 4.1 model tool calls per intent, against 3.4 before these rules) and a stiffer flow: the user taps a dish even when a strong model would have picked well.
- **A small, cheap model.** `gemini-3.5-flash-lite` with minimal thinking costs about $0.34 per 40-intent run at paid prices and answers in about 3 to 5 s a turn. It varies on the same input, though: "make it two" with an empty cart failed 3 times in `final-4` and once in `final-3`, on identical prompts, until code made that reply always end with a question. The free tier's 500 requests a day allows about two full runs.
- **Hand-written parsers over the model for limits, picks and yes.** Regexes for English and Hinglish are fast, testable and can't be argued with. But they only know the phrasings in their tests, so an unusual wording is missed: it is ignored rather than misread, and the model still sees the message.
- **One process.** Genie's turn lock, the rate limiters and the loopback MCP client live in memory. That keeps the deploy to one App Service and no Redis, but the app can't scale out as it is.
- **A stateless MCP server.** A fresh server per request needs no session store and survives restarts. It can't push anything to the client, so an MCP agent tracks by asking (`track_order`); the web chat's live tracking (G3) is a separate SSE route.
- **Lifecycle computed on read.** The status is a function of the clock, so no background job runs and a restart loses nothing. An order changes status only when someone reads it. So live tracking re-reads the order every 3 s while the stream is open, instead of running a ticker for every order.
- **A required address.** Every new account gets ETAs from its own area. The costs: an unserved city can't sign up (it has no areas), and an account without an address must add one at its next profile save. The eval token is unchanged, so eval users keep the city centre.
- **Areas instead of a geocoder.** An address places the customer at one of 6 area centres per city. That needs no external API, and ETAs are deterministic and testable, but they are only as precise as the area.
- **Cross-city dishes are allowed, with a warning.** A grader token in any city may call `get_menu` on R001 or add D0001, which are in Bengaluru, so those calls work and are marked `deliverable: false` instead of being rejected. The cost is that such a cart can be previewed and placed with only an `OUT_OF_CITY` warning.
- **The profile budget warns; chat limits block.** The dataset's one budget is a default, and a user may want more, so it doesn't block. A limit said in chat does. So a guardrail test that relies on the profile budget alone gets a warning, not a refusal.
- **Text-only history.** Earlier tool results are not replayed to the model, only the recent dishes, the cart and the picks, so prompts stay small. The model searches again when it needs an earlier result, which adds tool calls.
- **`NOT_FOUND` for another user's ids.** It never confirms that an id exists, at the cost of a less helpful error when a real user mistypes their own order id.
- **An independent eval checker.** `evals/checker.ts` re-implements the allergen, diet and budget checks from the raw data instead of importing `src/policy`. That duplicates code, but a shared bug would otherwise pass both the guardrails and the eval.
