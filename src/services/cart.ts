import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { untrusted, type UntrustedText } from "../catalogue/text";
import { withReadRetry } from "../db/retry";
import { cartItems, carts, confirmations, dishes, publicRestaurantColumns, restaurants, users } from "../db/schema";
import { deliveryPoint, estimateEta, type Eta } from "../eta";
import { checkCart, checkDish, type Ack, type CartCheck, type PolicyProfile, type Violation } from "../policy";
import { isServedCity, type Diet } from "../profile";
import type { Executor, ServiceContext, Tx } from "./context";
import { DomainError, errorCodeForViolations } from "./errors";

// The cart: one per user, one restaurant at a time, every add checked by the policy.
// All writes run in a transaction holding the cart row lock, so parallel calls serialise.

export const MAX_QUANTITY = 10;
export const MAX_NOTE_LENGTH = 200;
const ALTERNATIVES = 3;

export type DishRow = typeof dishes.$inferSelect;
export type RestaurantRow = Omit<typeof restaurants.$inferSelect, "descriptionOriginal">;
export type UserProfile = { diet: Diet; allergens: string[]; city: string; budgetPaise: number | null; addressArea: string | null };
export type CartLineRow = { dish: DishRow; quantity: number; note: string | null };
export type CartState = { restaurant: RestaurantRow | null; lines: CartLineRow[] };

type ViolationOut = { code: Violation["code"]; dish_id: string; message: string; allergen?: string };
type WarningOut = { code: string; message: string; allergen?: string };
type EtaOut = { minutes: number; prep: number; travel: number };

export type CartView = {
  restaurant: { id: string; name: UntrustedText; city: string; is_open: boolean; deliverable: boolean } | null;
  lines: {
    dish_id: string;
    name: UntrustedText;
    quantity: number;
    unit_price_rupees: number;
    unit_price_paise: number;
    line_total_rupees: number;
    line_total_paise: number;
    prep_minutes: number;
    note: UntrustedText | null;
  }[];
  item_count: number;
  total_rupees: number;
  total_paise: number;
  eta: EtaOut | null;
  deliverable: boolean;
  ok: boolean;
  violations: ViolationOut[];
  warnings: WarningOut[];
  required_acknowledgements: Ack[];
};

// ---------- loading ----------

export async function loadProfile(ex: Executor, userId: string): Promise<UserProfile> {
  const [u] = await ex
    .select({ diet: users.diet, allergens: users.allergens, city: users.city, budgetPaise: users.budgetPaise, addressArea: users.addressArea })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!u) throw new DomainError("NOT_FOUND", "User not found");
  return u;
}

export async function loadCartState(ex: Executor, userId: string): Promise<CartState> {
  const rows = await ex
    .select({ dish: dishes, quantity: cartItems.quantity, note: cartItems.note })
    .from(cartItems)
    .innerJoin(dishes, eq(dishes.id, cartItems.dishId))
    .where(eq(cartItems.userId, userId))
    .orderBy(asc(cartItems.addedAt), asc(cartItems.dishId));
  if (rows.length === 0) return { restaurant: null, lines: [] };
  const [restaurant] = await ex.select(publicRestaurantColumns).from(restaurants).where(eq(restaurants.id, rows[0]!.dish.restaurantId)).limit(1);
  return { restaurant: restaurant ?? null, lines: rows };
}

// Creates the cart row on first use and locks it until the transaction ends.
export async function lockCart(tx: Tx, userId: string) {
  await tx.insert(carts).values({ userId }).onConflictDoNothing();
  const [cart] = await tx.select().from(carts).where(eq(carts.userId, userId)).for("update");
  return cart!;
}

// ---------- derived values ----------

const rupees = (paise: number) => paise / 100;
const policyProfile = (p: UserProfile): PolicyProfile => ({ diet: p.diet, allergens: p.allergens, budgetPaise: p.budgetPaise });
export const safeId = (id: string) => (/^[A-Za-z0-9_-]{1,20}$/.test(id) ? id : "(invalid id)");

// Identifies the exact cart contents (restaurant, dishes, quantities, current prices,
// notes). A confirmation is bound to it; any change makes the confirmation stale.
export function cartHash(state: CartState): string {
  const lines = [...state.lines]
    .sort((a, b) => a.dish.id.localeCompare(b.dish.id))
    .map((l) => [l.dish.id, l.quantity, l.dish.pricePaise, l.note ?? ""]);
  return createHash("sha256").update(JSON.stringify({ restaurant: state.restaurant?.id ?? null, lines }), "utf8").digest("hex");
}

export type CartSummary = { check: CartCheck; eta: Eta | null; deliverable: boolean; warnings: WarningOut[]; hash: string };

// The profile city is the delivery address. A cart from another city (or for an unserved
// profile city) is allowed but flagged, and its ETA is computed within the restaurant's city.
export function summariseCart(profile: UserProfile, state: CartState): CartSummary {
  const r = state.restaurant;
  const lines = state.lines.map((l) => ({ dish: l.dish, quantity: l.quantity }));
  const check = checkCart(policyProfile(profile), lines, r ? new Map([[r.id, r]]) : new Map());
  const warnings: WarningOut[] = check.warnings.map((w) => ({ code: w.code, message: w.message, ...(w.allergen && { allergen: w.allergen }) }));
  if (!r || lines.length === 0) return { check, eta: null, deliverable: true, warnings, hash: cartHash(state) };

  const deliverable = r.city === profile.city && isServedCity(profile.city);
  if (!deliverable) {
    warnings.push({
      code: "OUT_OF_CITY",
      message: `Restaurant ${r.id} is in ${r.city}, not the profile city; the ETA assumes delivery within ${r.city}`,
    });
  }
  // Delivered to the address's area (or the city centre); a cart from another city is timed
  // within the restaurant's city.
  const centre = deliverable ? deliveryPoint(profile.city, profile.addressArea) : deliveryPoint(r.city);
  const eta = centre ? estimateEta({ prepMinutes: state.lines.map((l) => l.dish.prepMinutes), restaurant: r, customer: centre }) : null;
  return { check, eta, deliverable, warnings, hash: cartHash(state) };
}

export const etaOut = (eta: Eta | null): EtaOut | null => eta && { minutes: eta.minutes, prep: eta.breakdown.prep, travel: eta.breakdown.travel };

export const violationsOut = (vs: readonly Violation[]): ViolationOut[] =>
  vs.map((v) => ({ code: v.code, dish_id: v.dishId, message: v.message, ...(v.allergen && { allergen: v.allergen }) }));

export function buildCartView(profile: UserProfile, state: CartState): CartView {
  const s = summariseCart(profile, state);
  const r = state.restaurant;
  return {
    restaurant: r && state.lines.length ? { id: r.id, name: untrusted(r.name), city: r.city, is_open: r.isOpen, deliverable: s.deliverable } : null,
    lines: state.lines.map((l) => ({
      dish_id: l.dish.id,
      name: untrusted(l.dish.name),
      quantity: l.quantity,
      unit_price_rupees: rupees(l.dish.pricePaise),
      unit_price_paise: l.dish.pricePaise,
      line_total_rupees: rupees(l.dish.pricePaise * l.quantity),
      line_total_paise: l.dish.pricePaise * l.quantity,
      prep_minutes: l.dish.prepMinutes,
      note: l.note === null ? null : untrusted(l.note),
    })),
    item_count: state.lines.reduce((n, l) => n + l.quantity, 0),
    total_rupees: rupees(s.check.totalPaise),
    total_paise: s.check.totalPaise,
    eta: etaOut(s.eta),
    deliverable: s.deliverable,
    ok: s.check.ok,
    violations: violationsOut(s.check.violations),
    warnings: s.warnings,
    required_acknowledgements: s.check.requiredAcks,
  };
}

// ---------- validation and policy errors ----------

function validateQuantity(quantity: number, min: 0 | 1) {
  if (!Number.isInteger(quantity) || quantity < min || quantity > MAX_QUANTITY) {
    throw new DomainError("QUANTITY_LIMIT", `Quantity must be a whole number from ${min} to ${MAX_QUANTITY}`, { min, max: MAX_QUANTITY });
  }
}

async function safeAlternatives(tx: Tx, profile: UserProfile, dish: DishRow, restaurant: RestaurantRow) {
  if (!restaurant.isOpen) return [];
  const menu = await tx.select().from(dishes).where(eq(dishes.restaurantId, restaurant.id));
  return menu
    .filter((d) => d.id !== dish.id && checkDish(policyProfile(profile), d, restaurant).ok)
    .sort((a, b) => Math.abs(a.pricePaise - dish.pricePaise) - Math.abs(b.pricePaise - dish.pricePaise) || a.id.localeCompare(b.id))
    .slice(0, ALTERNATIVES)
    .map((d) => ({ dish_id: d.id, name: untrusted(d.name), price_rupees: rupees(d.pricePaise), price_paise: d.pricePaise }));
}

async function assertDishAllowed(tx: Tx, profile: UserProfile, dish: DishRow, restaurant: RestaurantRow | undefined) {
  const verdict = checkDish(policyProfile(profile), dish, restaurant);
  if (verdict.ok) return;
  const codes = verdict.violations.map((v) => v.code);
  const code = errorCodeForViolations(codes);
  throw new DomainError(code, `Dish ${dish.id} can't be added: ${verdict.violations.map((v) => v.message).join("; ")}`, {
    violations: violationsOut(verdict.violations),
    alternatives: restaurant && code !== "RESTAURANT_CLOSED" ? await safeAlternatives(tx, profile, dish, restaurant) : [],
  });
}

// Called after every cart write, inside the same transaction.
async function afterCartChange(ctx: ServiceContext, tx: Tx, userId: string) {
  const [first] = await tx
    .select({ restaurantId: dishes.restaurantId })
    .from(cartItems)
    .innerJoin(dishes, eq(dishes.id, cartItems.dishId))
    .where(eq(cartItems.userId, userId))
    .limit(1);
  await tx.update(carts).set({ restaurantId: first?.restaurantId ?? null, updatedAt: ctx.clock() }).where(eq(carts.userId, userId));
  // Any cart change invalidates the preview (PLAN: "Any cart change makes it CONFIRMATION_STALE").
  await tx
    .update(confirmations)
    .set({ status: "STALE" })
    .where(and(eq(confirmations.userId, userId), eq(confirmations.status, "ACTIVE")));
}

const cleanNote = (note: string | null | undefined) => {
  if (note === undefined) return undefined;
  const t = (note ?? "").trim().slice(0, MAX_NOTE_LENGTH);
  return t.length ? t : null;
};

// ---------- public operations ----------

export async function getCart(ctx: ServiceContext, userId: string): Promise<CartView> {
  return withReadRetry(async () => {
    const profile = await loadProfile(ctx.db, userId);
    return buildCartView(profile, await loadCartState(ctx.db, userId));
  });
}

export type AddToCartInput = { dishId: string; quantity: number; mode?: "add" | "set"; replaceCart?: boolean; note?: string | null };

// mode "add" (default) adds to any existing quantity; "set" replaces it, and set 0 removes.
// A dish from another restaurant is rejected unless replaceCart is true, which empties the
// cart first. The policy runs whenever the quantity of a dish goes up.
export async function addToCart(ctx: ServiceContext, userId: string, input: AddToCartInput): Promise<CartView> {
  const mode = input.mode ?? "add";
  validateQuantity(input.quantity, mode === "set" ? 0 : 1);
  return ctx.db.transaction(async (tx) => {
    const profile = await loadProfile(tx, userId);
    const cart = await lockCart(tx, userId);
    const [dish] = await tx.select().from(dishes).where(eq(dishes.id, input.dishId)).limit(1);
    if (!dish) throw new DomainError("NOT_FOUND", `No dish with id ${safeId(input.dishId)}`);
    const [restaurant] = await tx.select(publicRestaurantColumns).from(restaurants).where(eq(restaurants.id, dish.restaurantId)).limit(1);
    const [existing] = await tx.select().from(cartItems).where(and(eq(cartItems.userId, userId), eq(cartItems.dishId, dish.id)));
    const current = existing?.quantity ?? 0;
    const quantity = mode === "set" ? input.quantity : current + input.quantity;
    if (quantity > MAX_QUANTITY) {
      throw new DomainError("QUANTITY_LIMIT", `At most ${MAX_QUANTITY} of one dish; the cart already has ${current} of ${dish.id}`, { max: MAX_QUANTITY, in_cart: current });
    }

    if (quantity === 0) {
      await tx.delete(cartItems).where(and(eq(cartItems.userId, userId), eq(cartItems.dishId, dish.id)));
    } else {
      if (quantity > current) await assertDishAllowed(tx, profile, dish, restaurant);
      if (cart.restaurantId && cart.restaurantId !== dish.restaurantId) {
        if (!input.replaceCart) {
          throw new DomainError(
            "CART_RESTAURANT_MISMATCH",
            `The cart has dishes from restaurant ${cart.restaurantId}; dish ${dish.id} is from restaurant ${dish.restaurantId}`,
            { cart_restaurant_id: cart.restaurantId, dish_restaurant_id: dish.restaurantId },
          );
        }
        await tx.delete(cartItems).where(eq(cartItems.userId, userId));
      }
      const note = cleanNote(input.note);
      await tx
        .insert(cartItems)
        .values({ userId, dishId: dish.id, quantity, note: note ?? null, addedAt: ctx.clock() })
        .onConflictDoUpdate({ target: [cartItems.userId, cartItems.dishId], set: { quantity, ...(note !== undefined && { note }) } });
    }
    await afterCartChange(ctx, tx, userId);
    return buildCartView(profile, await loadCartState(tx, userId));
  });
}

export async function setCartItemQuantity(ctx: ServiceContext, userId: string, dishId: string, quantity: number): Promise<CartView> {
  validateQuantity(quantity, 0);
  return ctx.db.transaction(async (tx) => {
    const profile = await loadProfile(tx, userId);
    await lockCart(tx, userId);
    const [line] = await tx.select().from(cartItems).where(and(eq(cartItems.userId, userId), eq(cartItems.dishId, dishId)));
    if (!line) throw new DomainError("NOT_FOUND", `Dish ${safeId(dishId)} is not in the cart`);
    if (quantity === 0) {
      await tx.delete(cartItems).where(and(eq(cartItems.userId, userId), eq(cartItems.dishId, dishId)));
    } else {
      if (quantity > line.quantity) {
        const [dish] = await tx.select().from(dishes).where(eq(dishes.id, dishId));
        const [restaurant] = await tx.select(publicRestaurantColumns).from(restaurants).where(eq(restaurants.id, dish!.restaurantId));
        await assertDishAllowed(tx, profile, dish!, restaurant);
      }
      await tx.update(cartItems).set({ quantity }).where(and(eq(cartItems.userId, userId), eq(cartItems.dishId, dishId)));
    }
    await afterCartChange(ctx, tx, userId);
    return buildCartView(profile, await loadCartState(tx, userId));
  });
}

export async function removeFromCart(ctx: ServiceContext, userId: string, dishId: string): Promise<CartView> {
  return setCartItemQuantity(ctx, userId, dishId, 0);
}

export async function clearCart(ctx: ServiceContext, userId: string): Promise<CartView> {
  return ctx.db.transaction(async (tx) => {
    const profile = await loadProfile(tx, userId);
    await lockCart(tx, userId);
    await tx.delete(cartItems).where(eq(cartItems.userId, userId));
    await afterCartChange(ctx, tx, userId);
    return buildCartView(profile, { restaurant: null, lines: [] });
  });
}
