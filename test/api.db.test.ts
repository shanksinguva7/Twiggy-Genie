import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import { eq, inArray, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { generateToken, hashToken, TOKEN_TTL_MS } from "../src/auth/tokens";
import { createDb, createPool, pingDb, type Db } from "../src/db/client";
import { apiTokens, users } from "../src/db/schema";
import { startServer, type TestServer } from "./helpers/http";

// Integration tests against the local Docker Postgres (DATABASE_URL from .env).
// Every user they create is deleted in afterAll. If the database is unreachable the
// tests are skipped and a banner says how many; with REQUIRE_DB=1 they fail instead.

config({ quiet: true });

let pool: Pool | undefined;
let db: Db;
let srv: TestServer;
let reachable = false;
let defined = 0;
const createdUserIds = new Set<string>();

let now = new Date();
const clock = () => now;

const dbIt = (name: string, fn: () => Promise<void>) => {
  defined++;
  it(name, async ({ skip }) => {
    if (!reachable) skip();
    await fn();
  });
};

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (url) {
    pool = createPool(url);
    reachable = (await pingDb(pool)) && (await pool.query("select to_regclass('public.users') as t")).rows[0]?.t !== null;
  }
  if (!reachable) {
    const why = url ? "database unreachable or not migrated" : "DATABASE_URL not set";
    if (process.env.REQUIRE_DB === "1") throw new Error(`REQUIRE_DB=1 but ${why}`);
    const line = "!".repeat(78);
    console.warn(`\n${line}\n!!  SKIPPING ${defined} DATABASE INTEGRATION TESTS: ${why}.\n!!  Start it with: docker compose up -d && npm run db:migrate\n!!  Set REQUIRE_DB=1 to make this a failure.\n${line}\n`);
    return;
  }
  db = createDb(pool!);
  srv = await startServer(createApp({ checkDb: () => pingDb(pool!), db, clock }));
});

afterAll(async () => {
  if (reachable && createdUserIds.size) {
    await db.delete(users).where(inArray(users.id, [...createdUserIds]));
    const [left] = await db.select({ n: sql<number>`count(*)::int` }).from(users).where(inArray(users.id, [...createdUserIds]));
    expect(left?.n).toBe(0);
  }
  await srv?.close();
  await pool?.end();
});

// ---------- helpers ----------

const json = (method: string, body: unknown, token?: string): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
  body: JSON.stringify(body),
});

type Me = {
  id: string;
  email: string | null;
  is_eval: boolean;
  profile: { diet: string; allergens: string[]; city: string; city_served: boolean; budget: number | null; effective_budget: number };
};

async function trackOwner(token: string) {
  const [row] = await db.select({ userId: apiTokens.userId }).from(apiTokens).where(eq(apiTokens.tokenHash, hashToken(token)));
  if (row) createdUserIds.add(row.userId);
}

async function evalToken(profile: unknown): Promise<string> {
  const res = await srv.fetch("/api/eval/token", json("POST", profile));
  const body = (await res.json()) as { token: string };
  expect(res.status).toBe(200);
  expect(Object.keys(body)).toEqual(["token"]);
  await trackOwner(body.token);
  return body.token;
}

async function me(token?: string, path = "/api/me") {
  const res = await srv.fetch(path, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  return { status: res.status, headers: res.headers, body: (await res.json()) as Me & { error?: { code: string; message: string } } };
}

const uniqueEmail = () => `test+${randomUUID()}@example.test`;

// ---------- tests ----------

describe("POST /api/eval/token", () => {
  dbIt("returns exactly {token}, and the token works as a bearer on GET /api/me", async () => {
    const token = await evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    expect(token).toMatch(/^twg_[A-Za-z0-9_-]{43}$/);
    const r = await me(token);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ is_eval: true, email: null });
  });

  dbIt("the returned profile matches the one sent (after normalisation)", async () => {
    const token = await evalToken({ diet: "veg", allergens: ["Peanuts", "groundnut", "Tree Nut", "sesame"], city: "bangalore", budget: "350" });
    expect((await me(token)).body.profile).toEqual({
      diet: "veg",
      allergens: ["peanut", "tree_nut", "sesame"],
      city: "Bengaluru",
      city_served: true,
      budget: 350,
      effective_budget: 350,
      // Eval users have no address: ETAs come from the city centre, as before addresses.
      address: null,
      eta_from: "Bengaluru city centre",
    });
  });

  dbIt("missing budget is stored as null with an effective ₹500; unknown city is kept, not served", async () => {
    const token = await evalToken({ diet: "eggetarian", city: "Kolkata" });
    expect((await me(token)).body.profile).toEqual({
      diet: "eggetarian",
      allergens: [],
      city: "Kolkata",
      city_served: false,
      budget: null,
      effective_budget: 500,
      address: null,
      eta_from: "Kolkata city centre",
    });
  });

  dbIt("stores only the SHA-256 hash of the token, with a 24h expiry", async () => {
    now = new Date();
    const token = await evalToken({ diet: "nonveg", city: "Delhi" });
    const rows = await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, hashToken(token)));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0]!.expiresAt.getTime() - now.getTime()).toBe(TOKEN_TTL_MS);
  });

  dbIt("each call creates a different user", async () => {
    const a = await evalToken({ diet: "veg", city: "Pune" });
    const b = await evalToken({ diet: "veg", city: "Pune" });
    expect(a).not.toBe(b);
    expect((await me(a)).body.id).not.toBe((await me(b)).body.id);
  });

  dbIt("rejects an invalid profile with 400 and creates nothing", async () => {
    const res = await srv.fetch("/api/eval/token", json("POST", { diet: "vegan", city: "Pune" }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
  });
});

describe("authenticate: 401 cases", () => {
  dbIt("missing token -> 401 unauthorized with WWW-Authenticate: Bearer", async () => {
    const r = await me();
    expect(r.status).toBe(401);
    expect(r.body.error?.code).toBe("unauthorized");
    expect(r.headers.get("www-authenticate")).toMatch(/^Bearer /);
  });

  dbIt("malformed token -> 401 invalid_token", async () => {
    for (const bad of ["twg_short", "not-a-token", `${generateToken()}x`]) {
      const r = await me(bad);
      expect(r.status).toBe(401);
      expect(r.body.error?.code).toBe("invalid_token");
      expect(r.headers.get("www-authenticate")).toBe('Bearer realm="twiggy", error="invalid_token"');
    }
  });

  dbIt("unknown (well-formed) token -> 401 invalid_token", async () => {
    const r = await me(generateToken());
    expect(r.status).toBe(401);
    expect(r.body.error?.code).toBe("invalid_token");
  });

  dbIt("expired token -> 401, using the injectable clock", async () => {
    const issuedAt = new Date();
    now = issuedAt;
    const token = await evalToken({ diet: "veg", city: "Mumbai" });
    try {
      now = new Date(issuedAt.getTime() + TOKEN_TTL_MS - 1000);
      expect((await me(token)).status).toBe(200);
      now = new Date(issuedAt.getTime() + TOKEN_TTL_MS);
      expect((await me(token)).status).toBe(401);
      now = new Date(issuedAt.getTime() + TOKEN_TTL_MS + 60_000);
      const r = await me(token);
      expect(r.status).toBe(401);
      expect(r.body.error?.code).toBe("invalid_token");
    } finally {
      now = new Date();
    }
  });

  dbIt("revoked token -> 401", async () => {
    now = new Date();
    const token = await evalToken({ diet: "veg", city: "Hyderabad" });
    expect((await me(token)).status).toBe(200);
    await db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.tokenHash, hashToken(token)));
    expect((await me(token)).status).toBe(401);
  });
});

describe("isolation: user id comes only from the token", () => {
  dbIt("token B cannot see or change user A's data", async () => {
    now = new Date();
    const a = await evalToken({ diet: "veg", allergens: ["peanut"], city: "Pune", budget: 300 });
    const b = await evalToken({ diet: "nonveg", city: "Chennai" });
    const meA = (await me(a)).body;
    const meB = (await me(b)).body;
    expect(meA.id).not.toBe(meB.id);
    expect(meB.profile).toMatchObject({ diet: "nonveg", city: "Chennai", allergens: [] });

    // An id in the query string is ignored.
    expect((await me(b, `/api/me?user_id=${meA.id}&id=${meA.id}`)).body.id).toBe(meB.id);

    // An id in the body is ignored; only B's own row changes.
    const res = await srv.fetch("/api/me/profile", json("PUT", { user_id: meA.id, id: meA.id, city: "Mumbai", address: { line: "7 Hill Road", area: "Bandra West" } }, b));
    expect(res.status).toBe(200);
    expect(((await res.json()) as Me).id).toBe(meB.id);
    expect((await me(b)).body.profile.city).toBe("Mumbai");
    expect((await me(a)).body.profile).toMatchObject({ city: "Pune", diet: "veg", allergens: ["peanut"], budget: 300 });
  });
});

describe("PUT /api/me/profile", () => {
  dbIt("applies partial updates with the same validation", async () => {
    now = new Date();
    const token = await evalToken({ diet: "veg", allergens: ["peanut"], city: "Delhi", budget: 400 });
    const put = async (body: unknown) => {
      const res = await srv.fetch("/api/me/profile", json("PUT", body, token));
      return { status: res.status, body: (await res.json()) as Me & { error?: { code: string; message: string } } };
    };

    // An eval user has no address, so its first save must add one.
    const noAddress = await put({ allergens: ["milk"] });
    expect(noAddress.status).toBe(400);
    expect(noAddress.body.error?.message).toMatch(/^address: required/);
    expect((await put({ allergens: ["milk", "Prawns"], address: { line: "3 Lodhi Road", area: "Connaught Place" } })).body.profile).toMatchObject({ allergens: ["dairy", "shellfish"], diet: "veg", city: "Delhi" });
    expect((await put({ budget: null })).body.profile).toMatchObject({ budget: null, effective_budget: 500 });
    expect((await put({ budget: "250.50", city: "Madras", address: { line: "9 Beach Road", area: "T Nagar" } })).body.profile).toMatchObject({ budget: 250.5, city: "Chennai" });

    const badDiet = await put({ diet: "vegan" });
    expect(badDiet.status).toBe(400);
    expect(badDiet.body.error?.message).toMatch(/veg, jain, eggetarian, nonveg/);
    expect((await put({})).status).toBe(400);
    expect((await put({ budget: 0 })).status).toBe(400);
    expect((await me(token)).body.profile).toMatchObject({ diet: "veg", city: "Chennai", budget: 250.5 });
  });

  dbIt("requires auth", async () => {
    const res = await srv.fetch("/api/me/profile", json("PUT", { city: "Pune" }));
    expect(res.status).toBe(401);
  });
});

describe("delivery address", () => {
  const register = async (body: Record<string, unknown>) => {
    const res = await srv.fetch("/api/auth/register", json("POST", { email: uniqueEmail(), password: "address-pass", diet: "veg", city: "Bengaluru", ...body }));
    const out = (await res.json()) as { token?: string; error?: { message: string } };
    if (out.token) await trackOwner(out.token);
    return { status: res.status, ...out };
  };
  const profileOf = async (token: string) => (await me(token)).body.profile as Me["profile"] & { address: unknown; eta_from: string };

  dbIt("the eval token works exactly as before: it ignores an address, so ETAs use the city centre", async () => {
    const token = await evalToken({ diet: "veg", city: "Bengaluru", address: { line: "1 Test Road", area: "Koramangala" } });
    expect(await profileOf(token)).toMatchObject({ address: null, eta_from: "Bengaluru city centre" });
  });

  dbIt("sign-up requires an address line and an area; the area is checked against the city and named canonically", async () => {
    const r = await register({ address: { line: "  Flat 4B,\u0007 12th Main  ", area: "koramangala" } });
    expect(r.status).toBe(201);
    expect(await profileOf(r.token!)).toMatchObject({ address: { line: "Flat 4B, 12th Main", area: "Koramangala" }, eta_from: "Koramangala, Bengaluru" });

    const none = await register({});
    expect(none.status).toBe(400);
    expect(none.error?.message).toMatch(/address: required: give a delivery address line and area/);
    expect((await register({ address: { line: "Flat 9, MG Road" } })).status).toBe(400);
    expect((await register({ address: { line: "Flat 9, MG Road", area: "" } })).status).toBe(400);
    expect((await register({ address: null })).status).toBe(400);

    const wrongCity = await register({ address: { line: "Flat 1", area: "Bandra West" } });
    expect(wrongCity.status).toBe(400);
    expect(wrongCity.error?.message).toMatch(/address\.area: must be one of Koramangala, .* for Bengaluru/);
    // An unserved city has no delivery areas, so it can't sign up (the eval token still takes it).
    expect((await register({ city: "Shimla", address: { line: "Flat 1", area: "Mall Road" } })).error?.message).toMatch(/Shimla has no delivery areas/);
    // Only a line and an area: coordinates can't be smuggled in.
    expect((await register({ address: { line: "Flat 1", area: "Koramangala", lat: 51.5237, lng: -0.1585 } })).status).toBe(400);
    expect((await register({ address: { line: "x", area: "Koramangala" } })).status).toBe(400);
  });

  dbIt("every profile save needs an address; a new city needs a new one, and it can't be removed", async () => {
    const { token } = await register({ address: { line: "22 Residency Road", area: "MG Road" } });
    const put = async (body: unknown) => {
      const res = await srv.fetch("/api/me/profile", json("PUT", body, token));
      return { status: res.status, body: (await res.json()) as { profile: { address: unknown; eta_from: string; city: string }; error?: { message: string } } };
    };
    expect((await put({ budget: 600 })).body.profile).toMatchObject({ address: { line: "22 Residency Road", area: "MG Road" }, eta_from: "MG Road, Bengaluru" });
    expect((await put({ address: { line: "1 Sankey Road", area: "Malleshwaram" } })).body.profile).toMatchObject({ eta_from: "Malleshwaram, Bengaluru" });
    expect((await put({ city: "Bengaluru" })).body.profile).toMatchObject({ address: { area: "Malleshwaram" } });
    const moved = await put({ city: "Mumbai" });
    expect(moved.status).toBe(400);
    expect(moved.body.error?.message).toMatch(/address: required: give a delivery address in Mumbai/);
    expect((await put({ city: "Pune", address: { line: "5 North Main Road", area: "Koregaon Park" } })).body.profile).toMatchObject({ city: "Pune", eta_from: "Koregaon Park, Pune" });
    expect((await put({ address: { line: "5 North Main Road", area: "Koramangala" } })).status).toBe(400);
    expect((await put({ address: null })).status).toBe(400);
    expect((await put({ address: { line: "5 North Main Road" } })).status).toBe(400);
    expect((await me(token)).body.profile).toMatchObject({ city: "Pune", address: { line: "5 North Main Road", area: "Koregaon Park" } });
  });

  dbIt("an older account without an address keeps working until it saves its profile", async () => {
    const token = await evalToken({ diet: "veg", city: "Bengaluru" });
    expect(await profileOf(token)).toMatchObject({ address: null, eta_from: "Bengaluru city centre" });
    expect((await srv.fetch("/api/cart", { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    const save = await srv.fetch("/api/me/profile", json("PUT", { diet: "jain" }, token));
    expect(save.status).toBe(400);
    expect((await profileOf(token)).diet).toBe("veg");
  });

  dbIt("GET /api/areas lists each city's areas without a token", async () => {
    const res = await srv.fetch("/api/areas");
    const { areas } = (await res.json()) as { areas: Record<string, string[]> };
    expect(res.status).toBe(200);
    expect(Object.keys(areas).sort()).toEqual(["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"]);
    expect(areas.Bengaluru).toContain("Koramangala");
  });
});

const PUNE_ADDRESS = { line: "5 North Main Road", area: "Koregaon Park" };

describe("register and login", () => {
  dbIt("register returns {token}; email is stored lowercased; password only as a bcrypt hash", async () => {
    const email = uniqueEmail();
    const password = "correct horse battery";
    const res = await srv.fetch("/api/auth/register", json("POST", { email: `  ${email.toUpperCase()} `, password, diet: "jain", city: "Pune", address: PUNE_ADDRESS }));
    expect(res.status).toBe(201);
    const { token } = (await res.json()) as { token: string };
    await trackOwner(token);
    const r = await me(token);
    expect(r.body).toMatchObject({ email, is_eval: false, profile: { diet: "jain", city: "Pune" } });
    const [row] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, r.body.id));
    expect(row?.hash).toMatch(/^\$2[aby]\$10\$/);
    expect(row?.hash).not.toContain(password);
  });

  dbIt("duplicate email (any case) -> 409 email_taken", async () => {
    const email = uniqueEmail();
    const first = await srv.fetch("/api/auth/register", json("POST", { email, password: "password-1", diet: "veg", city: "Pune", address: PUNE_ADDRESS }));
    await trackOwner(((await first.json()) as { token: string }).token);
    const dup = await srv.fetch("/api/auth/register", json("POST", { email: email.toUpperCase(), password: "password-2", diet: "veg", city: "Pune", address: PUNE_ADDRESS }));
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: { code: string } }).error.code).toBe("email_taken");
  });

  dbIt("rejects a short password and a bad email with 400", async () => {
    const short = await srv.fetch("/api/auth/register", json("POST", { email: uniqueEmail(), password: "1234567", diet: "veg", city: "Pune", address: PUNE_ADDRESS }));
    expect(short.status).toBe(400);
    expect(((await short.json()) as { error: { message: string } }).error.message).toMatch(/password: must be at least 8/);
    const bad = await srv.fetch("/api/auth/register", json("POST", { email: "nope", password: "12345678", diet: "veg", city: "Pune", address: PUNE_ADDRESS }));
    expect(bad.status).toBe(400);
  });

  dbIt("logout revokes only that token: it gets 401 on the API and on /mcp, and the user's other token keeps working", async () => {
    const email = uniqueEmail();
    const reg = await srv.fetch("/api/auth/register", json("POST", { email, password: "logout-pass-1", diet: "veg", city: "Pune", address: PUNE_ADDRESS }));
    const first = ((await reg.json()) as { token: string }).token;
    await trackOwner(first);
    const login = await srv.fetch("/api/auth/login", json("POST", { email, password: "logout-pass-1" }));
    const second = ((await login.json()) as { token: string }).token;

    const out = await srv.fetch("/api/auth/logout", { method: "POST", headers: { authorization: `Bearer ${first}` } });
    expect(out.status).toBe(204);
    const after = await me(first);
    expect(after.status).toBe(401);
    const mcp = await srv.fetch("/mcp", { method: "POST", headers: { authorization: `Bearer ${first}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(mcp.status).toBe(401);
    // Logging out again, or without a token, is a 401 too.
    expect((await srv.fetch("/api/auth/logout", { method: "POST", headers: { authorization: `Bearer ${first}` } })).status).toBe(401);
    expect((await srv.fetch("/api/auth/logout", { method: "POST" })).status).toBe(401);
    // The other session is untouched.
    expect((await me(second)).status).toBe(200);
  });

  dbIt("an eval token can log out too, and POST /api/eval/token is unchanged", async () => {
    const token = await evalToken({ diet: "veg", city: "Pune" });
    expect((await srv.fetch("/api/auth/logout", { method: "POST", headers: { authorization: `Bearer ${token}` } })).status).toBe(204);
    expect((await me(token)).status).toBe(401);
    expect((await me(await evalToken({ diet: "veg", city: "Pune" }))).status).toBe(200);
  });

  dbIt("login returns a working token; failures don't reveal whether the email exists", async () => {
    const email = uniqueEmail();
    const reg = await srv.fetch("/api/auth/register", json("POST", { email, password: "s3cret-pass", diet: "veg", city: "Pune", address: PUNE_ADDRESS }));
    await trackOwner(((await reg.json()) as { token: string }).token);

    const ok = await srv.fetch("/api/auth/login", json("POST", { email: email.toUpperCase(), password: "s3cret-pass" }));
    expect(ok.status).toBe(200);
    const { token } = (await ok.json()) as { token: string };
    expect((await me(token)).body.email).toBe(email);

    const wrongPassword = await srv.fetch("/api/auth/login", json("POST", { email, password: "wrong-pass" }));
    const unknownEmail = await srv.fetch("/api/auth/login", json("POST", { email: uniqueEmail(), password: "wrong-pass" }));
    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(await wrongPassword.json()).toEqual(await unknownEmail.json());
  });
});
