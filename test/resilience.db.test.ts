import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import { Client, type Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { createDb, createPool, pingDb } from "../src/db/client";
import { withReadRetry } from "../src/db/retry";
import { startServer } from "./helpers/http";

// Connection resilience against the LOCAL Docker Postgres only (globalSetup refuses any
// other host). Each test opens its own pool, tagged with a unique application_name, and
// kills only that pool's backends from a separate admin connection.

config({ quiet: true });

const url = process.env.DATABASE_URL;
let admin: Client | undefined;
let reachable = false;
let defined = 0;
const pools: Pool[] = [];

const dbIt = (name: string, fn: () => Promise<void>, timeout = 20_000) => {
  defined++;
  it(name, async ({ skip }) => {
    if (!reachable) skip();
    await fn();
  }, timeout);
};

beforeAll(async () => {
  if (url) {
    const c = new Client({ connectionString: url, connectionTimeoutMillis: 2000 });
    c.on("error", () => {});
    reachable = await c.connect().then(() => true, () => false);
    if (reachable) admin = c;
  }
  if (!reachable) {
    const why = url ? "database unreachable" : "DATABASE_URL not set";
    if (process.env.REQUIRE_DB === "1") throw new Error(`REQUIRE_DB=1 but ${why}`);
    console.warn(`\n!!  SKIPPING ${defined} CONNECTION RESILIENCE TESTS: ${why}. Start it with: docker compose up -d\n`);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((p) => p.end()));
});

afterAll(async () => {
  await admin?.end();
});

function tagged(): { pool: Pool; app: string } {
  const app = `twiggy-test-${randomUUID().slice(0, 8)}`;
  const pool = createPool(url!, { application_name: app });
  pools.push(pool);
  return { pool, app };
}

// Terminates every backend of the tagged pool (optionally only active ones); returns how many.
async function killBackends(app: string, onlyActive = false): Promise<number> {
  const { rows } = await admin!.query<{ killed: boolean }>(
    `select pg_terminate_backend(pid) as killed from pg_stat_activity
      where application_name = $1 and pid <> pg_backend_pid() ${onlyActive ? "and state = 'active'" : ""}`,
    [app],
  );
  return rows.filter((r) => r.killed).length;
}

describe("connection resilience (local Postgres)", () => {
  dbIt("a read through withReadRetry succeeds after the pool's idle backend is terminated", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {}); // the pool's idle-client error log
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { pool, app } = tagged();
    await pool.query("select 1");
    expect(await killBackends(app)).toBe(1);

    const { rows } = await withReadRetry(() => pool.query<{ ok: number }>("select 1 as ok"));
    expect(rows[0]?.ok).toBe(1);
  });

  dbIt("a read killed mid-statement (57P01) is retried and succeeds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { pool, app } = tagged();
    let attempts = 0;
    const read = withReadRetry(() => {
      attempts++;
      return pool.query<{ ok: number }>("select pg_sleep(0.5), 1 as ok");
    });
    // Wait until the first attempt is running on the server, then kill it.
    for (let i = 0; i < 100 && (await killBackends(app, true)) === 0; i++) await new Promise((r) => setTimeout(r, 20));

    const { rows } = await read;
    expect(rows[0]?.ok).toBe(1);
    expect(attempts).toBe(2);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(["postgres transient error (57P01); retry 1/2 in 300ms"]);
  });

  dbIt("GET /health/db reports db: true after all of the pool's backends are terminated", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { pool, app } = tagged();
    await Promise.all([pool.query("select 1"), pool.query("select 1"), pool.query("select 1")]);
    expect(await killBackends(app)).toBeGreaterThan(0);

    const srv = await startServer(createApp({ checkDb: () => pingDb(pool) }));
    try {
      const res = await srv.fetch("/health/db");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, db: true });
    } finally {
      await srv.close();
    }
  });

  dbIt("acquiring a connection is retried (pool.connect), but a plain pool.query is not", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A 1ms connect timeout makes every connection attempt fail before any statement is sent.
    const pool = createPool(url!, { connectionTimeoutMillis: 1 });
    pools.push(pool);

    await expect(pool.connect()).rejects.toThrow(/timeout/);
    expect(warn).toHaveBeenCalledTimes(2); // 3 attempts: 2 retries

    warn.mockClear();
    await expect(pool.query("select 1")).rejects.toThrow(/timeout/);
    expect(warn).not.toHaveBeenCalled();
  });

  dbIt("a transaction that fails after it started is never retried", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { pool } = tagged();
    const db = createDb(pool);
    let runs = 0;
    await expect(
      db.transaction(async () => {
        runs++;
        throw Object.assign(new Error("simulated reset mid-transaction"), { code: "ECONNRESET" });
      }),
    ).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(runs).toBe(1);
  });
});
