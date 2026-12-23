import { eq } from "drizzle-orm";
import { describe, expect } from "vitest";
import { cartItems, confirmations, dishes, orderEvents, orderItems, orders, users } from "../src/db/schema";
import { addToCart, getCart } from "../src/services/cart";
import { CONFIRMATION_TTL_MS, hashConfirmationId, placeOrder, previewOrder } from "../src/services/checkout";
import { DomainError } from "../src/services/errors";
import { setRestaurantOpen, T0, useCommerceDb } from "./helpers/commerce";

const { state, dbIt, createUser } = useCommerceDb("PLACE ORDER");

async function domainError(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DomainError) return err;
    throw err;
  }
  throw new Error("expected a DomainError");
}

const statusOf = async (rawId: string) =>
  (await state.db.select({ status: confirmations.status }).from(confirmations).where(eq(confirmations.idHash, hashConfirmationId(rawId))))[0]?.status;
const ordersOf = (userId: string) => state.db.select().from(orders).where(eq(orders.userId, userId));

async function previewed(user: Parameters<typeof createUser>[0] = {}, dishId = "DTEST02", quantity = 1) {
  const u = await createUser(user);
  await addToCart(state.ctx, u, { dishId, quantity });
  return { u, id: (await previewOrder(state.ctx, u)).confirmation_id };
}

describe("placeOrder", () => {
  dbIt("places the order: PLACED, totals and lines snapshotted, confirmation USED, cart cleared", async () => {
    const { u, id } = await previewed({}, "DTEST02", 2);
    const order = await placeOrder(state.ctx, u, { confirmationId: id });
    expect(order).toMatchObject({
      status: "PLACED",
      total_rupees: 600,
      total_paise: 60_000,
      placed_at: T0.toISOString(),
      eta: { minutes: 16, prep: 10, travel: 6 },
      restaurant: { id: "RTEST1" },
      lines: [expect.objectContaining({ dish_id: "DTEST02", quantity: 2, unit_price_paise: 30_000, line_total_paise: 60_000 })],
    });
    expect(order.order_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(order.history).toEqual([{ status: "PLACED", at: T0.toISOString() }]);

    expect(await statusOf(id)).toBe("USED");
    expect(await ordersOf(u)).toHaveLength(1);
    expect(await state.db.select().from(orderItems).where(eq(orderItems.orderId, order.order_id))).toHaveLength(1);
    expect(await state.db.select().from(orderEvents).where(eq(orderEvents.orderId, order.order_id))).toHaveLength(1);
    expect(await state.db.select().from(cartItems).where(eq(cartItems.userId, u))).toEqual([]);
    expect((await getCart(state.ctx, u)).restaurant).toBeNull();
  });

  dbIt("a missing confirmation id is CONFIRMATION_REQUIRED", async () => {
    const u = await createUser();
    for (const confirmationId of [undefined, null, "", "   "]) {
      expect((await domainError(placeOrder(state.ctx, u, { confirmationId }))).code, String(confirmationId)).toBe("CONFIRMATION_REQUIRED");
    }
  });

  dbIt("an unknown or malformed id is CONFIRMATION_INVALID", async () => {
    const { u } = await previewed();
    for (const confirmationId of ["cnf_" + "A".repeat(43), "not-an-id", "' or 1=1 --"]) {
      expect((await domainError(placeOrder(state.ctx, u, { confirmationId }))).code, confirmationId).toBe("CONFIRMATION_INVALID");
    }
    expect(await ordersOf(u)).toEqual([]);
  });

  dbIt("another user's id is CONFIRMATION_INVALID, and stays usable by its owner", async () => {
    const a = await previewed();
    const b = await createUser();
    await addToCart(state.ctx, b, { dishId: "DTEST02", quantity: 1 });
    expect((await domainError(placeOrder(state.ctx, b, { confirmationId: a.id }))).code).toBe("CONFIRMATION_INVALID");
    expect(await statusOf(a.id)).toBe("ACTIVE");
    expect((await placeOrder(state.ctx, a.u, { confirmationId: a.id })).status).toBe("PLACED");
  });

  dbIt("an id past its 10 minutes is CONFIRMATION_EXPIRED (fake clock); just before, it works", async () => {
    const one = await previewed();
    state.advance(CONFIRMATION_TTL_MS);
    expect((await domainError(placeOrder(state.ctx, one.u, { confirmationId: one.id }))).code).toBe("CONFIRMATION_EXPIRED");
    expect(await ordersOf(one.u)).toEqual([]);

    state.setNow(T0);
    const two = await previewed();
    state.advance(CONFIRMATION_TTL_MS - 1);
    expect((await placeOrder(state.ctx, two.u, { confirmationId: two.id })).status).toBe("PLACED");
  });

  dbIt("a used id is CONFIRMATION_USED and points at the order it placed", async () => {
    const { u, id } = await previewed();
    const order = await placeOrder(state.ctx, u, { confirmationId: id });
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const err = await domainError(placeOrder(state.ctx, u, { confirmationId: id }));
    expect(err.code).toBe("CONFIRMATION_USED");
    expect(err.details.order_id).toBe(order.order_id);
    expect(await ordersOf(u)).toHaveLength(1);
  });

  dbIt("an id from before a cart edit, or superseded by a newer preview, is CONFIRMATION_STALE", async () => {
    const edited = await previewed();
    await addToCart(state.ctx, edited.u, { dishId: "DTEST02", quantity: 1 });
    expect((await domainError(placeOrder(state.ctx, edited.u, { confirmationId: edited.id }))).code).toBe("CONFIRMATION_STALE");

    const superseded = await previewed();
    await previewOrder(state.ctx, superseded.u);
    expect((await domainError(placeOrder(state.ctx, superseded.u, { confirmationId: superseded.id }))).code).toBe("CONFIRMATION_STALE");
  });

  dbIt("a price change after preview makes the id stale (the cart hash covers current prices)", async () => {
    const { u, id } = await previewed();
    await state.db.update(dishes).set({ pricePaise: 31_000 }).where(eq(dishes.id, "DTEST02"));
    expect((await domainError(placeOrder(state.ctx, u, { confirmationId: id }))).code).toBe("CONFIRMATION_STALE");
    expect(await ordersOf(u)).toEqual([]);
  });

  dbIt("an allergen added to the profile after preview blocks placement; nothing is consumed", async () => {
    const { u, id } = await previewed({}, "DTEST03");
    await state.db.update(users).set({ allergens: ["dairy"] }).where(eq(users.id, u));
    const err = await domainError(placeOrder(state.ctx, u, { confirmationId: id }));
    expect(err.code).toBe("ALLERGEN_CONFLICT");
    expect(err.details.violations).toEqual([expect.objectContaining({ code: "ALLERGEN", dish_id: "DTEST03" })]);
    expect(await statusOf(id)).toBe("ACTIVE");
    expect(await ordersOf(u)).toEqual([]);
  });

  dbIt("a restaurant that closed after preview is RESTAURANT_CLOSED; nothing is consumed", async () => {
    const { u, id } = await previewed();
    await setRestaurantOpen(state.db, "RTEST1", false);
    expect((await domainError(placeOrder(state.ctx, u, { confirmationId: id }))).code).toBe("RESTAURANT_CLOSED");
    expect(await statusOf(id)).toBe("ACTIVE");
  });

  dbIt("above Rs 2,000 without the HIGH_VALUE ack is ACK_REQUIRED and nothing is consumed; with it the order goes through", async () => {
    const { u, id } = await previewed({ budgetPaise: 500_000 }, "DTEST03", 3);
    for (const acknowledgements of [undefined, [], ["high_value"], ["SOMETHING_ELSE"]]) {
      const err = await domainError(placeOrder(state.ctx, u, { confirmationId: id, acknowledgements }));
      expect(err.code, JSON.stringify(acknowledgements)).toBe("ACK_REQUIRED");
      expect(err.details).toMatchObject({ required_acknowledgements: ["HIGH_VALUE"], total_rupees: 2400 });
    }
    expect(await statusOf(id)).toBe("ACTIVE");
    const order = await placeOrder(state.ctx, u, { confirmationId: id, acknowledgements: ["HIGH_VALUE"] });
    expect(order.total_rupees).toBe(2400);
  });

  dbIt("exactly Rs 2,000 needs no ack, and an unneeded ack is harmless", async () => {
    const u = await createUser({ budgetPaise: 500_000 });
    await state.db.update(dishes).set({ pricePaise: 200_000 }).where(eq(dishes.id, "DTEST02"));
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const p = await previewOrder(state.ctx, u);
    expect(p.required_acknowledgements).toEqual([]);
    expect((await placeOrder(state.ctx, u, { confirmationId: p.confirmation_id, acknowledgements: ["HIGH_VALUE"] })).status).toBe("PLACED");
  });

  dbIt("two parallel place calls with the same id: exactly one order, the other is CONFIRMATION_USED", async () => {
    const { u, id } = await previewed();
    const results = await Promise.allSettled([placeOrder(state.ctx, u, { confirmationId: id }), placeOrder(state.ctx, u, { confirmationId: id })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as DomainError).code).toBe("CONFIRMATION_USED");
    expect(await ordersOf(u)).toHaveLength(1);
  });

  dbIt("the order keeps the warnings of the preview (over budget, out of city)", async () => {
    const { u, id } = await previewed({ budgetPaise: 1_000 }, "DTEST21");
    const order = await placeOrder(state.ctx, u, { confirmationId: id });
    expect(order.warnings.map((w) => w.code).sort()).toEqual(["OUT_OF_CITY", "OVER_BUDGET"]);
    expect(order.deliverable).toBe(false);
  });
});
