# Deploying to Azure App Service

One Linux web app on a B1 App Service plan, Node 22, Always On, health check on `/health`.
The database is whatever Postgres 16 `DATABASE_URL` points at (Neon, Azure Database for
PostgreSQL, ...); the scripts never create or delete it.

Scripts (Windows PowerShell 5.1):

- `scripts/deploy-azure.ps1`: create or update everything and deploy. Safe to re-run.
- `scripts/destroy-azure.ps1`: delete the resource group after the evaluation.
- `scripts/package-app.ps1`: build and zip only (host-neutral; the deploy script calls it).

## Before the first deploy

1. Install the Azure CLI, then sign in and pick the subscription:

   ```powershell
   az login
   az account set --subscription <subscription-id>
   ```

2. Choose a region (`az account list-locations -o table`) and a globally unique app name;
   it becomes `<app>.azurewebsites.net` (Azure may add a suffix; the script reads the real
   hostname back).

3. Set a cost alert before creating anything: Azure portal → Cost Management → Budgets →
   Add, scoped to the subscription or the resource group, with an email alert. B1 bills
   for every hour the plan exists, used or not.

4. Get the connection string with **`sslmode=verify-full`**, for example
   `postgresql://USER:PASSWORD@HOST/DB?sslmode=verify-full`. With `verify-full`,
   node-postgres checks the server certificate and hostname against Node's CA list; without
   it the connection may be unencrypted. If the database is Azure Database for PostgreSQL,
   allow connections from Azure services in its networking settings.

## Set the variables (in the PowerShell session that runs the script)

`DATABASE_URL` is read from the session only. Typing it masked keeps it off the screen and
out of PSReadLine history:

```powershell
$s = Read-Host 'DATABASE_URL' -AsSecureString
$env:DATABASE_URL = [System.Net.NetworkCredential]::new('', $s).Password
Remove-Variable s
```

The script sets these app settings itself; you don't set them by hand:

| Setting | Value | Why |
|---|---|---|
| `DATABASE_URL` | from the session | Passed through a temp file (deleted after), never on a command line, never printed. |
| `NODE_ENV` | `production` | |
| `TRUST_PROXY` | `1` | App Service puts one proxy in front of the app; the client IP comes from `X-Forwarded-For`. |
| `PORT`, `WEBSITES_PORT` | `8080` | The app listens on `PORT`, else `WEBSITES_PORT`, on `0.0.0.0`. Both are set so the platform and the app agree. |
| `SCM_DO_BUILD_DURING_DEPLOYMENT` | `false` | The zip is prebuilt with production `node_modules`; no build on Azure. |

## Seed the database (once)

Migrations run on every start (`npm run start:prod` = migrate, then serve). The seed does
not; run it once from your machine in the same session:

```powershell
npm run db:migrate
npm run db:seed
```

The session's `DATABASE_URL` wins over `.env` (dotenv never overrides), so these hit the
production database. For the same reason, **don't run `npm test` in this session**: the
integration tests would run against production.

## Deploy

```powershell
.\scripts\deploy-azure.ps1 -ResourceGroup <rg> -AppName <app> -Region <region>
```

The script refuses to start if `DATABASE_URL` is missing or isn't a `postgres://` URL, and
warns if it lacks `sslmode=verify-full`. It builds before touching Azure, so a broken build
creates nothing. It echoes each `az` command (none contain secrets) and stops at the first
failure. The commands, in order:

```text
az account show --output none                          # signed in?
az account show --query name --output tsv              # prints the subscription name
npm run typecheck; npm run build; npm ci --omit=dev    # package-app.ps1 -> .deploy\app.zip
az group create --name <rg> --location <region> --output none
az appservice plan show --resource-group <rg> --name <app>-plan --output none
  missing: az appservice plan create --resource-group <rg> --name <app>-plan --location <region> --sku B1 --is-linux --output none
  exists:  az appservice plan update --resource-group <rg> --name <app>-plan --sku B1 --output none
az webapp show --resource-group <rg> --name <app> --output none
  missing: az webapp create --resource-group <rg> --plan <app>-plan --name <app> --runtime NODE:22-lts --output none
az webapp config appsettings set --resource-group <rg> --name <app> --settings @<temp-file> --output none
az webapp update --resource-group <rg> --name <app> --https-only true --output none
az webapp config set --resource-group <rg> --name <app> --always-on true --startup-file "npm run start:prod" --min-tls-version 1.2 --ftps-state Disabled --output none
az webapp config set --resource-group <rg> --name <app> --generic-configurations @<temp-file> --output none   # {"healthCheckPath":"/health"}
az webapp log config --resource-group <rg> --name <app> --docker-container-logging filesystem --output none
az webapp deploy --resource-group <rg> --name <app> --src-path .deploy\app.zip --type zip --output none
az webapp config show --resource-group <rg> --name <app> --query "{alwaysOn:..., healthCheckPath:..., runtime:..., startup:..., minTls:...}" --output table
az webapp show --resource-group <rg> --name <app> --query defaultHostName --output tsv
npm run smoke -- https://<hostname>
```

Re-running reuses the group, plan and app, re-applies every setting (app settings are
merged, never removed) and redeploys. An existing app keeps its runtime.

## Smoke test

```powershell
npm run smoke -- https://<app>.azurewebsites.net
```

It waits up to 5 minutes for `/health` (cold start plus migrations;
`SMOKE_WAIT_SECONDS` changes this), then checks `/health/db` reports `db: true`, that an
eval token works on `/api/me`, and that `/api/me` without a token is a 401. It exits 1 on
any failure and never prints the token. Each run creates one `is_eval` user.

Logs: `az webapp log tail --resource-group <rg> --name <app>`.

## After the evaluation

```powershell
.\scripts\destroy-azure.ps1 -ResourceGroup <rg>
Remove-Item Env:DATABASE_URL
```

It lists the group's resources and asks you to type the group name (or pass `-Force`).
The database is not in the group; delete it separately if you no longer need it. Remove
the cost alert last.
