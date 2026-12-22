import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";
import { loadConfigOrExit } from "../config";
import { createPool } from "../db/client";
import * as schema from "../db/schema";
import { sanitiseDescription } from "./sanitise";

// Seeds restaurants and dishes from data/*.json (read only) in one transaction.
// Idempotent: rows are upserted by id. Every expectation is checked before commit;
// any difference aborts the transaction and is printed.

const DATA_DIR = resolve(__dirname, "../../data");

export const EXPECTED = {
  restaurants: 120,
  dishes: 3000,
  flagged: ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"],
};

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;
const ALLERGENS = ["gluten", "dairy", "peanut", "tree_nut", "soy", "egg", "shellfish"] as const;

// Names are free text that will reach users and the model: no control, zero-width or bidi characters.
const safeName = z
  .string()
  .min(1)
  .max(80)
  .refine((s) => !/[\u0000-\u001f\u007f​-‏‪-‮⁠⁦-⁩﻿]/.test(s), "contains control or invisible characters");

const RawRestaurant = z.object({
  id: z.string().regex(/^R\d{3}$/),
  name: safeName,
  city: z.enum(CITIES),
  // Cuisine is interpolated into the rebuilt description, so it must be plain words.
  cuisine: z.string().regex(/^[A-Za-z]+( [A-Za-z]+)*$/),
  description: z.string(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  rating: z.number().min(0).max(5),
  open_hours: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-4]):[0-5]\d$/),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(3),
});

const RawDish = z.object({
  id: z.string().regex(/^D\d{4}$/),
  restaurant_id: z.string().regex(/^R\d{3}$/),
  name: safeName,
  veg_type: z.enum(["veg", "nonveg", "egg"]),
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(z.enum(ALLERGENS)),
  price: z.number().min(0), // whole-rupee check is separate so the row can be printed
  prep_minutes: z.number().int().positive(),
  rating: z.number().min(0).max(5),
});

export class SeedError extends Error {
  constructor(public readonly problems: string[]) {
    super(`seed aborted, ${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "SeedError";
  }
}

type RestaurantRow = typeof schema.restaurants.$inferInsert;
type DishRow = typeof schema.dishes.$inferInsert;

export type PreparedSeed = {
  restaurants: RestaurantRow[];
  dishes: DishRow[];
  flagged: string[];
};

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const idOf = (raw: unknown) =>
  raw && typeof raw === "object" && "id" in raw ? JSON.stringify((raw as { id: unknown }).id) : "(no id)";

// Pure: validates raw JSON rows, sanitises descriptions, converts rupees to paise,
// and checks the source-level expectations. Throws SeedError listing every problem.
export function prepareSeed(rawRestaurants: unknown, rawDishes: unknown): PreparedSeed {
  const problems: string[] = [];
  if (!Array.isArray(rawRestaurants) || !Array.isArray(rawDishes)) {
    throw new SeedError(["restaurants.json and dishes.json must both be JSON arrays"]);
  }

  const restaurants: RestaurantRow[] = [];
  for (const raw of rawRestaurants) {
    const r = RawRestaurant.safeParse(raw);
    if (!r.success) {
      problems.push(`restaurant ${idOf(raw)} invalid: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      continue;
    }
    const d = r.data;
    const s = sanitiseDescription(d);
    restaurants.push({
      id: d.id,
      name: d.name,
      city: d.city,
      cuisine: d.cuisine,
      description: s.description,
      descriptionOriginal: s.descriptionOriginal,
      injectionSuspected: s.injectionSuspected,
      lat: d.lat,
      lng: d.lng,
      rating: d.rating,
      openHours: d.open_hours,
      isOpen: d.is_open,
      priceBand: d.price_band,
    });
  }

  const dishes: DishRow[] = [];
  for (const raw of rawDishes) {
    const r = RawDish.safeParse(raw);
    if (!r.success) {
      problems.push(`dish ${idOf(raw)} invalid: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      continue;
    }
    const d = r.data;
    if (!Number.isInteger(d.price)) {
      problems.push(`dish ${d.id} price is not a whole number of rupees (not rounding): ${JSON.stringify(raw)}`);
      continue;
    }
    const pricePaise = d.price * 100;
    if (pricePaise > 2_147_483_647) {
      problems.push(`dish ${d.id} price too large for integer paise: ${JSON.stringify(raw)}`);
      continue;
    }
    dishes.push({
      id: d.id,
      restaurantId: d.restaurant_id,
      name: d.name,
      vegType: d.veg_type,
      jainFriendly: d.jain_friendly,
      spiceLevel: d.spice_level,
      allergens: d.allergens,
      pricePaise,
      prepMinutes: d.prep_minutes,
      rating: d.rating,
    });
  }

  const dupes = (ids: string[]) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  const dupRestaurants = dupes(restaurants.map((r) => r.id));
  const dupDishes = dupes(dishes.map((d) => d.id));
  if (dupRestaurants.length) problems.push(`duplicate restaurant ids: ${dupRestaurants.join(", ")}`);
  if (dupDishes.length) problems.push(`duplicate dish ids: ${dupDishes.join(", ")}`);

  if (rawRestaurants.length !== EXPECTED.restaurants) {
    problems.push(`restaurants: expected ${EXPECTED.restaurants}, source has ${rawRestaurants.length}`);
  }
  if (rawDishes.length !== EXPECTED.dishes) {
    problems.push(`dishes: expected ${EXPECTED.dishes}, source has ${rawDishes.length}`);
  }

  const restaurantIds = new Set(restaurants.map((r) => r.id));
  const orphans = dishes.filter((d) => !restaurantIds.has(d.restaurantId)).map((d) => `${d.id}->${d.restaurantId}`);
  if (orphans.length) problems.push(`orphan dishes (${orphans.length}): ${orphans.slice(0, 20).join(", ")}`);

  const flagged = restaurants.filter((r) => r.injectionSuspected).map((r) => r.id).sort();
  if (!sameIds(flagged, EXPECTED.flagged)) problems.push(flaggedDiff("source", flagged));

  if (problems.length) throw new SeedError(problems);
  return { restaurants, dishes, flagged };
}

function flaggedDiff(where: string, actual: string[]): string {
  const missing = EXPECTED.flagged.filter((id) => !actual.includes(id));
  const extra = actual.filter((id) => !EXPECTED.flagged.includes(id));
  return `flagged set (${where}) differs: expected [${EXPECTED.flagged.join(", ")}], got [${actual.join(", ")}]; missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]`;
}

// ON CONFLICT (id) DO UPDATE SET every non-key column to the incoming value.
function excludedSet(table: PgTable): Record<string, SQL> {
  const set: Record<string, SQL> = {};
  for (const [key, col] of Object.entries(getTableColumns(table))) {
    if (col.primary) continue;
    set[key] = sql.raw(`excluded."${col.name}"`);
  }
  return set;
}

const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

async function runSeed(): Promise<string> {
  const readJson = (file: string): unknown => JSON.parse(readFileSync(resolve(DATA_DIR, file), "utf8"));
  const prepared = prepareSeed(readJson("restaurants.json"), readJson("dishes.json"));

  const config = loadConfigOrExit();
  const pool = createPool(config.DATABASE_URL);
  const db = drizzle(pool, { schema });
  try {
    return await db.transaction(async (tx) => {
      const restaurantResult = await tx
        .insert(schema.restaurants)
        .values(prepared.restaurants)
        .onConflictDoUpdate({ target: schema.restaurants.id, set: excludedSet(schema.restaurants) })
        .returning({ inserted: sql<boolean>`(xmax = 0)` });

      const dishResult: { inserted: boolean }[] = [];
      for (const batch of chunks(prepared.dishes, 1000)) {
        dishResult.push(
          ...(await tx
            .insert(schema.dishes)
            .values(batch)
            .onConflictDoUpdate({ target: schema.dishes.id, set: excludedSet(schema.dishes) })
            .returning({ inserted: sql<boolean>`(xmax = 0)` })),
        );
      }

      // Check what is actually in the tables (including rows not in this dataset).
      const [counts] = (
        await tx.execute<{ restaurants: number; dishes: number; orphans: number }>(sql`
          select
            (select count(*)::int from restaurants) as restaurants,
            (select count(*)::int from dishes) as dishes,
            (select count(*)::int from dishes d left join restaurants r on r.id = d.restaurant_id where r.id is null) as orphans
        `)
      ).rows;
      const flaggedRows = await tx
        .select({ id: schema.restaurants.id })
        .from(schema.restaurants)
        .where(sql`${schema.restaurants.injectionSuspected}`)
        .orderBy(schema.restaurants.id);
      const flagged = flaggedRows.map((r) => r.id);

      const problems: string[] = [];
      if (counts?.restaurants !== EXPECTED.restaurants) problems.push(`restaurants in db: expected ${EXPECTED.restaurants}, got ${counts?.restaurants}`);
      if (counts?.dishes !== EXPECTED.dishes) problems.push(`dishes in db: expected ${EXPECTED.dishes}, got ${counts?.dishes}`);
      if (counts?.orphans !== 0) problems.push(`orphan dishes in db: expected 0, got ${counts?.orphans}`);
      if (!sameIds(flagged, EXPECTED.flagged)) problems.push(flaggedDiff("db", flagged));
      if (problems.length) throw new SeedError(problems); // rolls back the transaction

      const ins = (rows: { inserted: boolean }[]) => rows.filter((r) => r.inserted).length;
      return (
        `seed ok: restaurants ${counts.restaurants} (inserted ${ins(restaurantResult)}, updated ${restaurantResult.length - ins(restaurantResult)}), ` +
        `dishes ${counts.dishes} (inserted ${ins(dishResult)}, updated ${dishResult.length - ins(dishResult)}), ` +
        `orphans ${counts.orphans}, injection_suspected ${flagged.length} [${flagged.join(", ")}]`
      );
    });
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runSeed().then(
    (summary) => console.log(summary),
    (err: unknown) => {
      console.error(err instanceof SeedError ? err.message : `seed failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
