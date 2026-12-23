import { eq } from "drizzle-orm";
import { describe, expect } from "vitest";
import { users } from "../src/db/schema";
import { addToCart, clearCart, getCart, removeFromCart, setCartItemQuantity } from "../src/services/cart";
import { DomainError } from "../src/services/errors";
import { setRestaurantOpen, useCommerceDb } from "./helpers/commerce";

const { state, dbIt, createUser } = useCommerceDb("CART SERVICE", "cart_items");

// Resolves to the DomainError a call throws (fails the test if it doesn't throw one).
async function domainError(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DomainError) return err;
    throw err;
  }
  throw new Error("expected a DomainError");
}

describe("cart service", () => {
  dbIt("a new user's cart is empty", async () => {
    const view = await getCart(state.ctx, await createUser());
    expect(view).toMatchObject({ restaurant: null, lines: [], item_count: 0, total_paise: 0, total_rupees: 0, eta: null, ok: true, violations: [] });
  });

  dbIt("add a safe dish: one line, totals in rupees and paise, ETA from the profile city", async () => {
    const view = await addToCart(state.ctx, await createUser(), { dishId: "DTEST02", quantity: 2 });
    expect(view.restaurant).toMatchObject({ id: "RTEST1", name: { untrusted_text: "Test Kitchen One" }, is_open: true, deliverable: true });
    expect(view.lines).toEqual([
      expect.objectContaining({ dish_id: "DTEST02", name: { untrusted_text: "Test Lemon Rice" }, quantity: 2, unit_price_paise: 30_000, unit_price_rupees: 300, line_total_paise: 60_000, line_total_rupees: 600 }),
    ]);
    expect(view).toMatchObject({ item_count: 2, total_paise: 60_000, total_rupees: 600, deliverable: true, ok: true });
    // RTEST1 is 0.01 degrees north of the Bengaluru centre: 1.112 km, ceil(3 + 2.224) = 6 min.
    expect(view.eta).toEqual({ minutes: 16, prep: 10, travel: 6 });
  });

  dbIt("adding the same dish again sums the quantity; past 10 is QUANTITY_LIMIT and the cart is unchanged", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 4 });
    expect((await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 5 })).lines[0]!.quantity).toBe(9);
    const err = await domainError(addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 2 }));
    expect(err.code).toBe("QUANTITY_LIMIT");
    expect((await getCart(state.ctx, u)).lines[0]!.quantity).toBe(9);
  });

  dbIt("quantity must be a whole number from 1 to 10 when adding", async () => {
    const u = await createUser();
    for (const quantity of [0, -1, 11, 1.5]) {
      expect((await domainError(addToCart(state.ctx, u, { dishId: "DTEST02", quantity }))).code, String(quantity)).toBe("QUANTITY_LIMIT");
    }
  });

  dbIt("mode set replaces the quantity, and set with 0 removes the line", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 3 });
    expect((await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1, mode: "set" })).lines[0]!.quantity).toBe(1);
    expect((await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 0, mode: "set" })).lines).toEqual([]);
  });

  dbIt("update quantity, remove and clear", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    await addToCart(state.ctx, u, { dishId: "DTEST03", quantity: 1 });
    expect((await setCartItemQuantity(state.ctx, u, "DTEST02", 5)).lines.find((l) => l.dish_id === "DTEST02")!.quantity).toBe(5);
    expect((await removeFromCart(state.ctx, u, "DTEST03")).lines.map((l) => l.dish_id)).toEqual(["DTEST02"]);
    expect((await domainError(removeFromCart(state.ctx, u, "DTEST03"))).code).toBe("NOT_FOUND");
    expect((await domainError(setCartItemQuantity(state.ctx, u, "DTEST04", 2))).code).toBe("NOT_FOUND");
    expect((await clearCart(state.ctx, u))).toMatchObject({ restaurant: null, lines: [], total_paise: 0 });
  });

  dbIt("an unknown dish id is NOT_FOUND with a hint", async () => {
    const err = await domainError(addToCart(state.ctx, await createUser(), { dishId: "D9999", quantity: 1 }));
    expect(err.code).toBe("NOT_FOUND");
    expect(err.hint).toMatch(/search|menu/i);
  });

  dbIt("a dish with the user's allergen is ALLERGEN_CONFLICT: violation codes, no dish text, safe alternatives", async () => {
    const u = await createUser({ allergens: ["peanut"] });
    const err = await domainError(addToCart(state.ctx, u, { dishId: "DTEST01", quantity: 1 }));
    expect(err.code).toBe("ALLERGEN_CONFLICT");
    expect(err.details.violations).toEqual([expect.objectContaining({ code: "ALLERGEN", dish_id: "DTEST01", allergen: "peanut" })]);
    expect(JSON.stringify({ message: err.message, details: err.details.violations })).not.toMatch(/Laddoo/i);
    const alternatives = err.details.alternatives as { dish_id: string }[];
    expect(alternatives.length).toBeGreaterThan(0);
    expect(alternatives.map((a) => a.dish_id)).not.toContain("DTEST01");
    expect((await getCart(state.ctx, u)).lines).toEqual([]);
  });

  dbIt("a dish that breaks the diet is DIET_CONFLICT", async () => {
    const err = await domainError(addToCart(state.ctx, await createUser({ diet: "veg" }), { dishId: "DTEST04", quantity: 1 }));
    expect(err.code).toBe("DIET_CONFLICT");
    expect(err.details.violations).toEqual([expect.objectContaining({ code: "DIET", dish_id: "DTEST04" })]);
  });

  dbIt("a closed restaurant's dish is RESTAURANT_CLOSED", async () => {
    await setRestaurantOpen(state.db, "RTEST2", false);
    const err = await domainError(addToCart(state.ctx, await createUser(), { dishId: "DTEST11", quantity: 1 }));
    expect(err.code).toBe("RESTAURANT_CLOSED");
    expect(err.details.violations).toEqual([expect.objectContaining({ code: "CLOSED" })]);
  });

  dbIt("a dish from a second restaurant is CART_RESTAURANT_MISMATCH naming both; nothing is replaced unless replaceCart", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const err = await domainError(addToCart(state.ctx, u, { dishId: "DTEST11", quantity: 1 }));
    expect(err.code).toBe("CART_RESTAURANT_MISMATCH");
    expect(err.details).toMatchObject({ cart_restaurant_id: "RTEST1", dish_restaurant_id: "RTEST2" });
    expect((await getCart(state.ctx, u)).lines.map((l) => l.dish_id)).toEqual(["DTEST02"]);

    const replaced = await addToCart(state.ctx, u, { dishId: "DTEST11", quantity: 1, replaceCart: true });
    expect(replaced.restaurant?.id).toBe("RTEST2");
    expect(replaced.lines.map((l) => l.dish_id)).toEqual(["DTEST11"]);
  });

  dbIt("an out-of-city dish is allowed with an OUT_OF_CITY warning; ETA uses the restaurant's own city centre", async () => {
    const view = await addToCart(state.ctx, await createUser({ city: "Bengaluru" }), { dishId: "DTEST21", quantity: 1 });
    expect(view.deliverable).toBe(false);
    expect(view.restaurant).toMatchObject({ id: "RTEST3", city: "Mumbai", deliverable: false });
    expect(view.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "OUT_OF_CITY" })]));
    expect(view.eta).toEqual({ minutes: 8 + 3, prep: 8, travel: 3 }); // RTEST3 sits on the Mumbai centre
  });

  dbIt("an unserved profile city gets the same warning and a restaurant-city ETA", async () => {
    const view = await addToCart(state.ctx, await createUser({ city: "Kolkata" }), { dishId: "DTEST02", quantity: 1 });
    expect(view.deliverable).toBe(false);
    expect(view.warnings.map((w) => w.code)).toContain("OUT_OF_CITY");
    expect(view.eta).toEqual({ minutes: 16, prep: 10, travel: 6 });
  });

  dbIt("view re-checks against the current profile: a new allergen shows as a violation; over budget is a warning", async () => {
    const u = await createUser({ budgetPaise: 50_000 });
    await addToCart(state.ctx, u, { dishId: "DTEST03", quantity: 1 });
    await state.db.update(users).set({ allergens: ["dairy"] }).where(eq(users.id, u));
    const view = await getCart(state.ctx, u);
    expect(view.ok).toBe(false);
    expect(view.violations).toEqual([expect.objectContaining({ code: "ALLERGEN", dish_id: "DTEST03", allergen: "dairy" })]);
    expect(view.warnings.map((w) => w.code)).toContain("OVER_BUDGET");
  });

  dbIt("ETA of a multi-item cart uses the longest prep time", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const view = await addToCart(state.ctx, u, { dishId: "DTEST03", quantity: 1 });
    expect(view.eta).toEqual({ minutes: 25 + 6, prep: 25, travel: 6 });
  });

  dbIt("two parallel adds of the same dish both count (the cart row is locked)", async () => {
    const u = await createUser();
    await Promise.all([addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 }), addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 })]);
    expect((await getCart(state.ctx, u)).lines[0]!.quantity).toBe(2);
  });

  dbIt("a note is kept on the line and returned as untrusted text", async () => {
    const view = await addToCart(state.ctx, await createUser(), { dishId: "DTEST02", quantity: 1, note: "less oil please" });
    expect(view.lines[0]!.note).toEqual({ untrusted_text: "less oil please" });
  });
});
