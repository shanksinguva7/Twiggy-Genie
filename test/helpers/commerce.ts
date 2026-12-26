import { config } from "dotenv";
import { inArray, like, or, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { afterAll, beforeAll, it } from "vitest";
import type { Clock } from "../../src/auth/tokens";
import { createDb, createPool, pingDb, type Db } from "../../src/db/client";
import { dishes, restaurants, users } from "../../src/db/schema";
import type { Diet } from "../../src/profile";
import type { ServiceContext } from "../../src/services/context";

// Shared setup for the commerce tests, against the LOCAL Postgres only (globalSetup
// refuses any other host). Each file gets its own fixture restaurants and dishes
// (ids starting RTEST / DTEST, never dataset ids). Seeded rows are never modified.
// Every user and fixture row is deleted afterwards.
//
// The DB test files run one at a time (vitest.config.mts: fileParallelism false), so
// fixtures and the seeded-count checks of other files never overlap.

config({ quiet: true });

export const T0 = new Date("2026-12-24T12:00:00.000Z");

export const fixtureRestaurants = [
  { id: "RTEST1", name: "Test Kitchen One", city: "Bengaluru", cuisine: "South Indian", lat: 12.97194, lng: 77.595915, isOpen: true },
  { id: "RTEST2", name: "Test Kitchen Two", city: "Bengaluru", cuisine: "North Indian", lat: 12.95194, lng: 77.595915, isOpen: true },
  { id: "RTEST3", name: "Test Kitchen Three", city: "Mumbai", cuisine: "Street Food", lat: 19.0527, lng: 72.871245, isOpen: true },
] as const;

export const fixtureDishes = [
  { id: "DTEST01", restaurantId: "RTEST1", name: "Test Peanut Laddoo", vegType: "veg", jainFriendly: false, allergens: ["peanut"], pricePaise: 15_000, prepMinutes: 15 },
  { id: "DTEST02", restaurantId: "RTEST1", name: "Test Lemon Rice", vegType: "veg", jainFriendly: true, allergens: [], pricePaise: 30_000, prepMinutes: 10 },
  { id: "DTEST03", restaurantId: "RTEST1", name: "Test Paneer Thali", vegType: "veg", jainFriendly: false, allergens: ["dairy"], pricePaise: 80_000, prepMinutes: 25 },
  { id: "DTEST04", restaurantId: "RTEST1", name: "Test Chicken Curry", vegType: "nonveg", jainFriendly: false, allergens: [], pricePaise: 40_000, prepMinutes: 20 },
  { id: "DTEST11", restaurantId: "RTEST2", name: "Test Veg Pulao", vegType: "veg", jainFriendly: true, allergens: [], pricePaise: 25_000, prepMinutes: 12 },
  { id: "DTEST21", restaurantId: "RTEST3", name: "Test Vada Pav", vegType: "veg", jainFriendly: false, allergens: ["gluten"], pricePaise: 5_000, prepMinutes: 8 },
] as const;

export async function resetFixtures(db: Db) {
  for (const r of fixtureRestaurants) {
    const row = {
      ...r,
      description: `${r.cuisine} favourites in ${r.city}, cooked fresh.`,
      descriptionOriginal: `${r.cuisine} favourites in ${r.city}, cooked fresh.`,
      injectionSuspected: false,
      rating: 4.2,
      openHours: "10:00-23:00",
      priceBand: 2,
    };
    await db.insert(restaurants).values(row).onConflictDoUpdate({ target: restaurants.id, set: row });
  }
  for (const d of fixtureDishes) {
    const row = { ...d, allergens: [...d.allergens], spiceLevel: 2, rating: 4.0 };
    await db.insert(dishes).values(row).onConflictDoUpdate({ target: dishes.id, set: row });
  }
}

export async function setRestaurantOpen(db: Db, id: string, isOpen: boolean) {
  await db.update(restaurants).set({ isOpen }).where(sql`${restaurants.id} = ${id}`);
}

export type TestUser = { diet?: Diet; allergens?: string[]; city?: string; budgetPaise?: number | null; addressLine?: string | null; addressArea?: string | null };

export function useCommerceDb(label: string, requiredTable = "orders") {
  let pool: Pool | undefined;
  let reachable = false;
  let defined = 0;
  const created = new Set<string>();
  let now = T0;
  const state = {
    db: undefined as unknown as Db,
    clock: (() => now) as Clock,
    setNow: (d: Date) => void (now = d),
    advance: (ms: number) => void (now = new Date(now.getTime() + ms)),
    ctx: undefined as unknown as ServiceContext,
  };

  beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (url) {
      pool = createPool(url);
      reachable =
        (await pingDb(pool)) &&
        (await pool.query("select to_regclass($1) as t", [`public.${requiredTable}`])).rows[0]?.t !== null &&
        (await pool.query<{ n: number }>("select count(*)::int as n from restaurants where id like 'R___'")).rows[0]?.n === 120;
    }
    if (!reachable) {
      const why = url ? "database unreachable, not migrated or not seeded" : "DATABASE_URL not set";
      if (process.env.REQUIRE_DB === "1") throw new Error(`REQUIRE_DB=1 but ${why}`);
      console.warn(`\n!!  SKIPPING ${defined} ${label} TESTS: ${why}. Run: docker compose up -d && npm run db:migrate && npm run db:seed\n`);
      return;
    }
    state.db = createDb(pool!);
    state.ctx = { db: state.db, clock: state.clock, simSpeed: 12 };
    await resetFixtures(state.db);
  });

  afterAll(async () => {
    if (reachable) {
      if (created.size) await state.db.delete(users).where(inArray(users.id, [...created]));
      await state.db.delete(dishes).where(like(dishes.id, "DTEST%"));
      await state.db.delete(restaurants).where(or(like(restaurants.id, "RTEST%")));
    }
    await pool?.end();
  });

  const dbIt = (name: string, fn: () => Promise<void>, timeout = 20_000) => {
    defined++;
    it(
      name,
      async ({ skip }) => {
        if (!reachable) skip();
        now = T0;
        await resetFixtures(state.db);
        await fn();
      },
      timeout,
    );
  };

  async function createUser(p: TestUser = {}): Promise<string> {
    const [row] = await state.db
      .insert(users)
      .values({ diet: p.diet ?? "nonveg", allergens: p.allergens ?? [], city: p.city ?? "Bengaluru", budgetPaise: p.budgetPaise ?? null, addressLine: p.addressLine ?? null, addressArea: p.addressArea ?? null, isEval: true })
      .returning({ id: users.id });
    created.add(row!.id);
    return row!.id;
  }

  return { state, dbIt, createUser };
}
