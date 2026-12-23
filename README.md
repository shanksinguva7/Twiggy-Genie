# Twiggy Genie

Food-ordering commerce API (with an MCP server and the Genie agent to come) on Postgres.
See `docs/PLAN.md` for the build plan and `docs/data-audit.md` for the dataset audit.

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
