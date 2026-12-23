import { eq, inArray } from "drizzle-orm";
import { restaurantMenu, searchCatalogue, type MenuFilters, type MenuResponse, type SearchFilters, type SearchResponse } from "../catalogue";
import { withReadRetry } from "../db/retry";
import { dishes, publicRestaurantColumns, restaurants } from "../db/schema";
import { loadProfile, safeId } from "./cart";
import type { ServiceContext } from "./context";
import { DomainError } from "./errors";

// Search and menus for one user: load the profile and the rows, then the pure functions in
// src/catalogue apply the filters and the policy. Reads only (retried on transient errors).

export async function searchRestaurants(ctx: ServiceContext, userId: string, filters: SearchFilters): Promise<SearchResponse> {
  return withReadRetry(async () => {
    const profile = await loadProfile(ctx.db, userId);
    const rs = await ctx.db.select(publicRestaurantColumns).from(restaurants).where(eq(restaurants.city, profile.city));
    const ds = rs.length ? await ctx.db.select().from(dishes).where(inArray(dishes.restaurantId, rs.map((r) => r.id))) : [];
    const result = searchCatalogue(profile, { restaurants: rs, dishes: ds }, filters);
    if (!result.ok) {
      const { code, message, ...details } = result.error;
      throw new DomainError(code, message, { served_cities: details.served_cities });
    }
    return result.body;
  });
}

export async function getMenu(ctx: ServiceContext, userId: string, restaurantId: string, filters: MenuFilters): Promise<MenuResponse> {
  return withReadRetry(async () => {
    const profile = await loadProfile(ctx.db, userId);
    const [restaurant] = /^[A-Za-z0-9_-]{1,20}$/.test(restaurantId)
      ? await ctx.db.select(publicRestaurantColumns).from(restaurants).where(eq(restaurants.id, restaurantId)).limit(1)
      : [];
    if (!restaurant) throw new DomainError("NOT_FOUND", `No restaurant with id ${safeId(restaurantId)}`);
    const menu = await ctx.db.select().from(dishes).where(eq(dishes.restaurantId, restaurant.id));
    return restaurantMenu(profile, restaurant, menu, filters);
  });
}
