// Post-deploy smoke test, host-neutral: npm run smoke -- <base-url>
// Waits for /health (cold starts and migrations take a while), then checks /health/db,
// an eval token round trip through /api/me, and that /api/me rejects a missing token.
// Each run creates one is_eval user. The token is never printed.

const WAIT_SECONDS = Number(process.env.SMOKE_WAIT_SECONDS ?? 300);
const REQUEST_TIMEOUT_MS = 15_000;

type Result = { status: number; body: unknown };

async function call(base: string, path: string, init: RequestInit = {}): Promise<Result> {
  const res = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep the raw text
  }
  return { status: res.status, body };
}

function parseBase(arg: string | undefined): string {
  if (!arg) throw new Error("usage: npm run smoke -- <base-url>   e.g. https://<app>.azurewebsites.net");
  const url = new URL(arg);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("base URL must be http(s)");
  return url.origin;
}

async function waitForHealth(base: string): Promise<void> {
  const deadline = Date.now() + WAIT_SECONDS * 1000;
  let last = "no response";
  for (;;) {
    try {
      const r = await call(base, "/health");
      if (r.status === 200) return;
      last = `HTTP ${r.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`/health not ready after ${WAIT_SECONDS}s (last: ${last})`);
    console.log(`waiting for /health (${last})...`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null;

async function main() {
  const base = parseBase(process.argv[2]);
  console.log(`smoke test against ${base}`);
  await waitForHealth(base);

  let token = "";
  const checks: Array<[string, () => Promise<string | null>]> = [
    ["GET /health returns {ok:true}", async () => {
      const r = await call(base, "/health");
      return r.status === 200 && JSON.stringify(r.body) === '{"ok":true}' ? null : `HTTP ${r.status}`;
    }],
    ["GET /health/db reports db: true", async () => {
      const r = await call(base, "/health/db");
      return r.status === 200 && isObj(r.body) && r.body.db === true ? null : `HTTP ${r.status}, db=${isObj(r.body) ? r.body.db : "?"}`;
    }],
    ["POST /api/eval/token returns a token", async () => {
      const r = await call(base, "/api/eval/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }),
      });
      if (r.status !== 200 || !isObj(r.body) || typeof r.body.token !== "string" || !r.body.token.startsWith("twg_")) {
        return `HTTP ${r.status}${isObj(r.body) && isObj(r.body.error) ? ` ${r.body.error.code}` : ""}`;
      }
      token = r.body.token;
      return null;
    }],
    ["GET /api/me with the token returns the eval profile", async () => {
      if (!token) return "skipped: no token";
      const r = await call(base, "/api/me", { headers: { authorization: `Bearer ${token}` } });
      const p = isObj(r.body) && isObj(r.body.profile) ? r.body.profile : undefined;
      const ok = r.status === 200 && isObj(r.body) && r.body.is_eval === true && p?.city === "Bengaluru" && p?.diet === "veg";
      return ok ? null : `HTTP ${r.status}`;
    }],
    ["GET /api/me without a token is 401 unauthorized", async () => {
      const r = await call(base, "/api/me");
      return r.status === 401 && isObj(r.body) && isObj(r.body.error) && r.body.error.code === "unauthorized" ? null : `HTTP ${r.status}`;
    }],
  ];

  let failed = 0;
  for (const [name, run] of checks) {
    let problem: string | null;
    try {
      problem = await run();
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    console.log(`${problem ? "FAIL" : "PASS"}  ${name}${problem ? `  (${problem})` : ""}`);
    if (problem) failed++;
  }
  console.log(failed ? `${failed} of ${checks.length} checks failed` : `all ${checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err: unknown) => {
  console.error(`smoke test failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
