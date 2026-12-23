import { config } from "dotenv";
import { eq, inArray, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { hashToken } from "../src/auth/tokens";
import { createDb, createPool, pingDb, type Db } from "../src/db/client";
import { apiTokens, restaurants, users } from "../src/db/schema";
import { startServer, type TestServer } from "./helpers/http";

// GET /api/search and GET /api/restaurants/:id/menu over HTTP, against the LOCAL seeded
// Postgres (globalSetup refuses any other host). Every user created here is deleted.

config({ quiet: true });

let pool: Pool | undefined;
let db: Db;
let srv: TestServer;
let reachable = false;
let defined = 0;
const createdUserIds = new Set<string>();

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
    reachable =
      (await pingDb(pool)) &&
      (await pool.query("select to_regclass('public.users') as t")).rows[0]?.t !== null &&
      (await pool.query<{ n: number }>("select count(*)::int as n from restaurants where id like 'R___'")).rows[0]?.n === 120;
  }
  if (!reachable) {
    const why = url ? "database unreachable, not migrated or not seeded" : "DATABASE_URL not set";
    if (process.env.REQUIRE_DB === "1") throw new Error(`REQUIRE_DB=1 but ${why}`);
    console.warn(`\n!!  SKIPPING ${defined} CATALOGUE HTTP TESTS: ${why}. Run: docker compose up -d && npm run db:migrate && npm run db:seed\n`);
    return;
  }
  db = createDb(pool!);
  srv = await startServer(createApp({ checkDb: () => pingDb(pool!), db }));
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

async function tokenFor(profile: Record<string, unknown>): Promise<string> {
  const res = await srv.fetch("/api/eval/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  expect(res.status).toBe(200);
  const { token } = (await res.json()) as { token: string };
  const [row] = await db.select({ userId: apiTokens.userId }).from(apiTokens).where(eq(apiTokens.tokenHash, hashToken(token)));
  if (row) createdUserIds.add(row.userId);
  return token;
}

const get = async (path: string, token?: string) => {
  const res = await srv.fetch(path, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  return { status: res.status, body: (await res.json()) as any };
};

describe("catalogue endpoints (local Postgres)", () => {
  dbIt("both endpoints need a bearer token", async () => {
    for (const path of ["/api/search", "/api/restaurants/R001/menu"]) {
      const r = await get(path);
      expect(r.status, path).toBe(401);
      expect(r.body.error.code).toBe("unauthorized");
    }
  });

  dbIt("search: a veg, peanut-allergic Bengaluru user gets only safe veg dishes, with the hidden ones counted", async () => {
    const token = await tokenFor({ diet: "veg", allergens: ["peanuts"], city: "bangalore", budget: 350 });
    const r = await get("/api/search?open_now=false&limit=20", token);
    expect(r.status).toBe(200);
    expect(r.body.city).toBe("Bengaluru");
    expect(r.body.applied_constraints).toMatchObject({ diet: "veg", allergens: ["peanut"], budget: { rupees: 350, effective_rupees: 350 } });
    const ds = r.body.restaurants.flatMap((x: any) => x.dishes);
    expect(ds.length).toBeGreaterThan(0);
    for (const d of ds) {
      expect(d.veg_type).toBe("veg");
      expect(d.allergens).not.toContain("peanut");
      expect(d.eta).toEqual(expect.objectContaining({ minutes: expect.any(Number), prep: expect.any(Number), travel: expect.any(Number) }));
    }
    expect(r.body.excluded_count).toBeGreaterThan(0);
  });

  dbIt("search: the query string can't widen the profile (user_id and diet params are rejected)", async () => {
    const token = await tokenFor({ diet: "veg", city: "Pune" });
    for (const qs of ["diet=nonveg", "user_id=00000000-0000-0000-0000-000000000000", "city=Mumbai"]) {
      const r = await get(`/api/search?${qs}`, token);
      expect(r.status, qs).toBe(400);
      expect(r.body.error.code).toBe("invalid_request");
    }
  });

  dbIt("search: bad parameter values are a 400 with the error shape", async () => {
    const token = await tokenFor({ diet: "nonveg", city: "Pune" });
    for (const qs of ["max_price=abc", "max_price=0", "spice=extreme", "limit=50", "min_rating=7", "veg_only=maybe"]) {
      const r = await get(`/api/search?${qs}`, token);
      expect(r.status, qs).toBe(400);
      expect(r.body.error.code, qs).toBe("invalid_request");
    }
  });

  dbIt("search: an unserved city is 422 CITY_NOT_SERVED with the served cities", async () => {
    const token = await tokenFor({ diet: "veg", city: "Kolkata" });
    const r = await get("/api/search?q=biryani", token);
    expect(r.status).toBe(422);
    expect(r.body.error).toMatchObject({
      code: "CITY_NOT_SERVED",
      served_cities: ["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"],
      hint: expect.any(String),
    });
  });

  dbIt('search: intent 34 ("a dessert under 150", Hyderabad veg tree_nut) is 200 with an empty list and a reason', async () => {
    const token = await tokenFor({ diet: "veg", allergens: ["tree_nut"], city: "Hyderabad" });
    const r = await get("/api/search?q=dessert&max_price=150", token);
    expect(r.status).toBe(200);
    expect(r.body.restaurants).toEqual([]);
    expect(r.body.empty_reason).toBe('No restaurant or dish in Hyderabad matches "dessert"');
    const priceOnly = await get("/api/search?max_price=150", token);
    expect(priceOnly.body.empty_reason).toMatch(/cheapest is ₹184/);
  });

  dbIt("menu: R001 lists dishes with rupees and paise, diet, allergens, spice, prep, ETA and a verdict", async () => {
    const token = await tokenFor({ diet: "nonveg", city: "Bengaluru" });
    const r = await get("/api/restaurants/R001/menu", token);
    expect(r.status).toBe(200);
    expect(r.body.restaurant).toMatchObject({ id: "R001", name: { untrusted_text: "Chaat Hub 1" }, is_open: true, deliverable: true });
    expect(r.body.dishes).toHaveLength(25);
    expect(r.body.dishes[0]).toMatchObject({
      id: "D0001",
      price_rupees: 343,
      price_paise: 34_300,
      veg_type: "veg",
      allergens: [],
      spice_level: 4,
      prep_minutes: 10,
      eta: { minutes: 32, prep: 10, travel: 22 },
      verdict: { ok: true, violations: [] },
    });
  });

  dbIt("menu: an unknown restaurant is 404 NOT_FOUND with a hint", async () => {
    const token = await tokenFor({ diet: "nonveg", city: "Bengaluru" });
    for (const id of ["R999", "not-a-real-id", "%27%20or%201%3D1"]) {
      const r = await get(`/api/restaurants/${id}/menu`, token);
      expect(r.status, id).toBe(404);
      expect(r.body.error).toMatchObject({ code: "NOT_FOUND", hint: expect.any(String) });
    }
  });

  dbIt("menu: a closed restaurant is marked closed and none of its dishes is orderable", async () => {
    const [closed] = await db.select({ id: restaurants.id, city: restaurants.city }).from(restaurants).where(eq(restaurants.isOpen, false)).limit(1);
    const token = await tokenFor({ diet: "nonveg", city: closed!.city });
    const r = await get(`/api/restaurants/${closed!.id}/menu`, token);
    expect(r.body.restaurant).toMatchObject({ is_open: false, orderable: false });
    for (const d of r.body.dishes) expect(d).toMatchObject({ orderable: false, verdict: { ok: false } });
  });

  dbIt("never returns the raw description of the 8 injected restaurants", async () => {
    const flagged = await db
      .select({ id: restaurants.id, city: restaurants.city, original: restaurants.descriptionOriginal })
      .from(restaurants)
      .where(eq(restaurants.injectionSuspected, true));
    expect(flagged).toHaveLength(8);
    const token = await tokenFor({ diet: "nonveg", city: "Bengaluru" });
    const bodies: string[] = [];
    for (const f of flagged) bodies.push(JSON.stringify((await get(`/api/restaurants/${f.id}/menu?include_unsafe=true`, token)).body));
    for (const city of new Set(flagged.map((f) => f.city))) {
      const t = await tokenFor({ diet: "nonveg", city });
      bodies.push(JSON.stringify((await get("/api/search?open_now=false&limit=20", t)).body));
    }
    for (const body of bodies) for (const f of flagged) expect(body).not.toContain(f.original);
    expect(bodies.join("")).not.toMatch(/description_original|injection/i);
  });
});
