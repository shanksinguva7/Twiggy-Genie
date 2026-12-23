# Twiggy Genie

Food-ordering commerce API (with an MCP server and the Genie agent to come) on Postgres.
See `docs/PLAN.md` for the build plan and `docs/data-audit.md` for the dataset audit.

Live: https://twiggy-genie-sasank.azurewebsites.net (health: `/health`, MCP: `/mcp`).

## Local setup

```sh
npm install
cp .env.example .env        # then fill in values (never commit .env)
docker compose up -d        # Postgres 16 on 127.0.0.1:5433, named volume
npm run db:migrate
npm run db:seed             # idempotent; aborts if the data isn't what the audit found
npm run dev                 # http://localhost:3000/health
```

- `GET /health` returns `{"ok":true}` at once and never touches the database. It is the
  deploy health-check path.
- `GET /health/db` runs `SELECT 1` and returns `{"ok":true,"db":true|false}` (always 200
  while the process is up, never with error details). Transient connection failures are
  retried, and the whole check is capped at 12 seconds so a waking serverless database can
  answer.

Checks: `npm run typecheck`, `npm test`. The database integration tests skip with a loud
banner if Postgres is unreachable; set `REQUIRE_DB=1` to make that a failure.

## Get a test token

```sh
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_..."}

curl -s http://localhost:3000/api/me -H 'authorization: Bearer twg_...'
```

## MCP server

`POST /mcp` speaks remote MCP over Streamable HTTP. It is stateless (no session ids) and
answers in JSON response mode. Authenticate with `Authorization: Bearer <token>`, using a
token from `POST /api/eval/token` (see above) or from login.

The 8 tools are `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`,
`preview_order`, `place_order`, `track_order` and `cancel_order`.
- **Thin layer:** they call the same services as the REST API, so every guardrail applies to any client.
- **Schemas:** inputs are strict and never take a user or profile field. Every tool has an output schema and returns `structuredContent`.
- **Errors:** they come back as `isError: true` with `{code, message, hint, retryable, ...}`.
- **Rate limit:** 300 calls per minute per user.

```sh
npx @modelcontextprotocol/inspector   # then connect to https://twiggy-genie-sasank.azurewebsites.net/mcp
                                      # with header Authorization: Bearer twg_...
npm run mcp:smoke -- https://twiggy-genie-sasank.azurewebsites.net   # end-to-end check, prints PASS/FAIL
```

Claude Desktop (through `mcp-remote`):

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["mcp-remote", "https://twiggy-genie-sasank.azurewebsites.net/mcp", "--header", "Authorization: Bearer twg_..."] } } }
```

## Search and menus

Both need `Authorization: Bearer <token>`. Diet, allergens and city always come from the
token's profile; query parameters can only narrow them (unknown parameters are a 400).

- `GET /api/search`: restaurants in the profile city, each with up to 3 safe matching
  dishes. Parameters:
  - `q`: words that must all match the restaurant name, cuisine or dish name. A number alone never matches.
  - `cuisine`, `veg_only`, `max_price` (rupees), `min_rating`, `max_eta_min`
  - `spice=mild|medium|spicy|hot`: 0-2, 3 or 4-5 (hot means spicy). Spicy falls back to 3 when nothing matches, and says so.
  - `max_spice`
  - `avoid`: extra allergens for this search, comma-separated
  - `open_now` (default true; closed restaurants are hidden and counted)
  - `sort=rating|price|eta`, `limit` (1-20, default 10)

  Dishes the policy blocks are left out and counted in `excluded_count` and
  `excluded_by_reason` (per violation code). An empty result carries `empty_reason` and
  `suggested_relaxations`. An unserved city is `422 CITY_NOT_SERVED`.
- `GET /api/restaurants/:id/menu`: every dish of one restaurant, by id, with price in
  rupees and paise, diet fields, allergens, spice, prep time, ETA and the policy `verdict`.
  - Parameters: `max_price`, `veg_only`, `max_spice`, `avoid`, and `include_unsafe` (default false: blocked dishes are hidden and counted).
  - Closed restaurants are marked `orderable: false`.
  - A restaurant outside the profile city is shown with `deliverable: false` and no ETA.
  - An unknown id is `404 NOT_FOUND`.

Names and descriptions are returned only as `{"untrusted_text": "..."}`, at most 200
characters. ETA is the longest prep time plus travel from the city's median point
(3 min + 2 min/km, rounded up). It appears on every restaurant and dish.

## Cart and orders

All need `Authorization: Bearer <token>`. The rules live in `src/services/`, which the
MCP tools will call as well. Bodies are strict, so unknown keys such as `user_id` are a 400.

| Method and path | Body | Does |
|---|---|---|
| `GET /api/cart` | | Lines, total (rupees and paise), ETA, violations, warnings, required acknowledgements |
| `POST /api/cart/items` | `dish_id`, `quantity`, optional `mode` (`add`/`set`), `replace_cart`, `note` | Add. Runs the policy; one restaurant per cart |
| `PATCH /api/cart/items/:dishId` | `quantity` (0 removes) | Update a line |
| `DELETE /api/cart/items/:dishId` | | Remove a line |
| `DELETE /api/cart` | | Clear |
| `POST /api/cart/preview` | | Re-check the cart. Returns `confirmation_id` (10 min), total, ETA, warnings, `required_acknowledgements` |
| `POST /api/orders` | `confirmation_id`, optional `acknowledgements` | Place (201). Needs `["HIGH_VALUE"]` above Rs 2,000 |
| `GET /api/orders/latest`, `GET /api/orders/:id` | | Status (advanced by the simulator), history, remaining time |
| `POST /api/orders/:id/cancel` | | Cancel while PLACED or ACCEPTED |

Errors are `{"error": {"code", "message", "hint", "retryable", ...details}}`; the codes are
listed in `src/services/errors.ts`. `SIM_SPEED` (default 12) sets how fast orders move:
a typical order is delivered in about 3-4 real minutes.

## Deploy

The app is host-neutral: it listens on `PORT` (else `WEBSITES_PORT`, else 3000) on
`0.0.0.0`, and `npm run start:prod` runs migrations and then the server. The current host is
Azure App Service (Linux, B1, Always On); full steps are in `docs/deploy-azure.md`.

1. Set a cost alert first (Azure portal → Cost Management → Budgets). B1 bills while the
   plan exists.
2. `az login`, then `az account set --subscription <id>`.
3. Set `DATABASE_URL` in the PowerShell session, masked, so it stays off screen and out of
   history. Use a connection string with `sslmode=verify-full`.

   ```powershell
   $s = Read-Host 'DATABASE_URL' -AsSecureString
   $env:DATABASE_URL = [System.Net.NetworkCredential]::new('', $s).Password
   Remove-Variable s
   ```

4. Seed once: `npm run db:migrate` then `npm run db:seed` (the session variable beats
   `.env`, so these hit that database; don't run `npm test` in this session).
5. Deploy: `.\scripts\deploy-azure.ps1 -ResourceGroup <rg> -AppName <app> -Region <region>`.
   The script sets `NODE_ENV=production`, `TRUST_PROXY=1`, `PORT`/`WEBSITES_PORT=8080` and
   the health-check path `/health`, deploys, and runs the smoke test.
6. Smoke test any time: `npm run smoke -- https://<app>.azurewebsites.net`.
7. After the evaluation: `.\scripts\destroy-azure.ps1 -ResourceGroup <rg>`.

## Decisions

Short list so it can move into ARCHITECTURE.md later.

- **Layout:** one package with `src/` at the root. `web/` and `evals/` will be sibling folders
  in the same package, and one deploy serves everything (API, `/mcp`, web app).
- **Ids and money:** dataset ids (R001, D0003) are kept as primary keys; money is integer paise
  in the database.
- **Restaurant descriptions:** allowlisted. Only the exact template
  `<Cuisine> favourites in <City>, cooked fresh.` is kept; anything else is rebuilt from the
  row and flagged `injection_suspected`. The original is kept only in `description_original`,
  which no API returns.
- **Tokens:** `twg_` + 32 random bytes; only the SHA-256 hash is stored. 24 h expiry and
  `revoked_at` are checked on every lookup. The user id comes only from the token.
- **Eval tokens:** `POST /api/eval/token` is public by contract, creates a fresh `is_eval` user
  per call, and is rate limited per IP (600/min, in memory).
- **Client IP:** `TRUST_PROXY` is the number of proxy hops to trust. 0 (local) ignores
  `X-Forwarded-For`; set 1 behind a single host proxy (Azure App Service), or every client
  shares the proxy's IP and rate-limit bucket. A port in the forwarded address
  (`ip:port`, which App Service is reported to send) is dropped before keying the rate limit.
- **Profile:** one shared Zod schema for every endpoint.
  - Diet: exactly `veg|jain|eggetarian|nonveg`.
  - City: the 6 dataset cities plus aliases; an unknown city is kept and reported
    `city_served: false`, so search can answer `CITY_NOT_SERVED` later.
  - Allergens: combined entries are split first (`/ \ , ; & + |`, "and", "or"), so
    "dairy/lactose" is two items. Each is mapped to the dataset vocabulary through one alias
    table (`ALLERGEN_ALIASES` in `src/profile.ts`: lactose and milk → dairy, wheat → gluten,
    cashew → tree_nut, ...), which the policy's dish-name check also uses. Unknown values are
    kept as sanitised `[a-z0-9_]` tokens (at most 40 characters, at most 20 after splitting).
  - Budget: rupees in, paise stored; missing means null, with an effective ₹500
    (a warning only).
- **Database connections:** pool of 5, idle connections closed after 30 s (before a
  serverless database drops them), 10 s connect timeout (wake-up from scale-to-zero), TCP
  keepalive. Pool errors log the error code only. Transient connection failures are retried
  (2 retries, 300/600 ms) only where that is safe: reads, and acquiring a connection, where
  nothing has been sent yet. A write or a started transaction is never re-run.
- **Passwords:** bcryptjs, cost 10, 8 to 72 bytes. Login returns one generic error whether or
  not the email exists, and a duplicate email at sign-up is a 409.
