import { eq, inArray } from "drizzle-orm";
import type { Request, Router } from "express";
import { z } from "zod";
import type { Auth, AuthUser } from "../auth/tokens";
import { restaurantMenu, searchCatalogue, SEARCH_LIMIT, SPICE_RANGES, type SearchProfile } from "../catalogue";
import type { Db } from "../db/client";
import { withReadRetry } from "../db/retry";
import { dishes, publicRestaurantColumns, restaurants } from "../db/schema";
import { HttpError } from "../http/errors";
import { describeIssues, parseBudgetRupees, splitAllergens } from "../profile";

// GET /api/search and GET /api/restaurants/:id/menu, behind bearer auth. The profile
// (diet, allergens, city, budget) always comes from the token's user; query parameters
// can only narrow it.

const Bool = z.enum(["true", "false", "1", "0"], { error: "must be true or false" }).transform((v) => v === "true" || v === "1");
const WholeNumber = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().min(min, `must be at least ${min}`).max(max, `must be at most ${max}`));
const Rupees = z.string().transform((v, ctx) => {
  const paise = parseBudgetRupees(v);
  if (paise === null) {
    ctx.addIssue({ code: "custom", message: "must be a positive number of rupees with at most 2 decimals" });
    return z.NEVER;
  }
  return paise;
});
const Rating = z
  .string()
  .regex(/^\d(\.\d+)?$/, "must be a number from 0 to 5")
  .transform(Number)
  .pipe(z.number().max(5, "must be a number from 0 to 5"));
const Avoid = z.string().max(400).transform(splitAllergens);

const SearchQuery = z.strictObject({
  q: z.string().max(100).optional(),
  cuisine: z.string().max(40).optional(),
  veg_only: Bool.optional(),
  max_price: Rupees.optional(),
  min_rating: Rating.optional(),
  max_eta_min: WholeNumber(1, 240).optional(),
  spice: z.enum(Object.keys(SPICE_RANGES) as [keyof typeof SPICE_RANGES, ...(keyof typeof SPICE_RANGES)[]]).optional(),
  max_spice: WholeNumber(0, 5).optional(),
  avoid: Avoid.optional(),
  open_now: Bool.optional(),
  sort: z.enum(["rating", "price", "eta"]).optional(),
  limit: WholeNumber(1, SEARCH_LIMIT.max).optional(),
});

const MenuQuery = z.strictObject({
  max_price: Rupees.optional(),
  veg_only: Bool.optional(),
  max_spice: WholeNumber(0, 5).optional(),
  avoid: Avoid.optional(),
  include_unsafe: Bool.optional(),
});

function parseQuery<S extends z.ZodType>(schema: S, query: unknown): z.output<S> {
  const r = schema.safeParse(query ?? {});
  if (!r.success) throw new HttpError(400, "invalid_request", describeIssues(r.error));
  return r.data;
}

const profileOf = (u: AuthUser): SearchProfile => ({ diet: u.diet, allergens: u.allergens, city: u.city, budgetPaise: u.budgetPaise });

// Reads only, so safe to retry on a transient connection failure.
const loadCity = async (db: Db, city: string) => {
  const rs = await withReadRetry(() => db.select(publicRestaurantColumns).from(restaurants).where(eq(restaurants.city, city)));
  if (rs.length === 0) return { restaurants: rs, dishes: [] };
  const ds = await withReadRetry(() => db.select().from(dishes).where(inArray(dishes.restaurantId, rs.map((r) => r.id))));
  return { restaurants: rs, dishes: ds };
};

export function registerCatalogueRoutes(router: Router, deps: () => { db: Db; auth: Auth }) {
  router.get("/search", async (req: Request, res) => {
    const { db, auth } = deps();
    const user = await auth.authenticate(req);
    const q = parseQuery(SearchQuery, req.query);
    const profile = profileOf(user);
    const result = searchCatalogue(profile, await loadCity(db, profile.city), {
      q: q.q,
      cuisine: q.cuisine,
      vegOnly: q.veg_only,
      maxPricePaise: q.max_price,
      minRating: q.min_rating,
      maxEtaMin: q.max_eta_min,
      spice: q.spice,
      maxSpice: q.max_spice,
      avoid: q.avoid,
      openNow: q.open_now,
      sort: q.sort,
      limit: q.limit,
    });
    if (!result.ok) {
      const { code, message, ...details } = result.error;
      throw new HttpError(422, code, message, {}, details);
    }
    res.status(200).json(result.body);
  });

  router.get("/restaurants/:id/menu", async (req: Request<{ id: string }>, res) => {
    const { db, auth } = deps();
    const user = await auth.authenticate(req);
    const q = parseQuery(MenuQuery, req.query);
    const id = req.params.id;
    const [restaurant] = /^[A-Za-z0-9_-]{1,20}$/.test(id)
      ? await withReadRetry(() => db.select(publicRestaurantColumns).from(restaurants).where(eq(restaurants.id, id)).limit(1))
      : [];
    if (!restaurant) {
      throw new HttpError(404, "NOT_FOUND", "No restaurant with that id", {}, { hint: "Use a restaurant id from /api/search results, e.g. R001" });
    }
    const menuDishes = await withReadRetry(() => db.select().from(dishes).where(eq(dishes.restaurantId, restaurant.id)));
    res.status(200).json(
      restaurantMenu(profileOf(user), restaurant, menuDishes, {
        maxPricePaise: q.max_price,
        vegOnly: q.veg_only,
        maxSpice: q.max_spice,
        avoid: q.avoid,
        includeUnsafe: q.include_unsafe,
      }),
    );
  });
}
