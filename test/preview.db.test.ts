import { and, eq } from "drizzle-orm";
import { describe, expect } from "vitest";
import { confirmations, users } from "../src/db/schema";
import { addToCart, clearCart, removeFromCart } from "../src/services/cart";
import { CONFIRMATION_TTL_MS, hashConfirmationId, previewOrder } from "../src/services/checkout";
import { DomainError } from "../src/services/errors";
import { setRestaurantOpen, T0, useCommerceDb } from "./helpers/commerce";

const { state, dbIt, createUser } = useCommerceDb("PREVIEW SERVICE", "confirmations");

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

const confirmationsOf = (userId: string) => state.db.select().from(confirmations).where(eq(confirmations.userId, userId));

describe("previewOrder", () => {
  dbIt("an empty cart is CART_EMPTY and issues nothing", async () => {
    const u = await createUser();
    expect((await domainError(previewOrder(state.ctx, u))).code).toBe("CART_EMPTY");
    expect(await confirmationsOf(u)).toEqual([]);
  });

  dbIt("a valid cart gets a random confirmation id, 10-minute expiry, total, ETA, warnings and acknowledgements", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 2 });
    const p = await previewOrder(state.ctx, u);
    expect(p.confirmation_id).toMatch(/^cnf_[A-Za-z0-9_-]{43}$/);
    expect(p).toMatchObject({
      expires_at: new Date(T0.getTime() + CONFIRMATION_TTL_MS).toISOString(),
      total_rupees: 600,
      total_paise: 60_000,
      eta: { minutes: 16, prep: 10, travel: 6 },
      required_acknowledgements: [],
      restaurant: { id: "RTEST1" },
    });
    expect(p.lines).toHaveLength(1);
    expect(CONFIRMATION_TTL_MS).toBe(10 * 60 * 1000);
  });

  dbIt("only a hash of the id is stored, bound to the user, the cart hash and the total", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const p = await previewOrder(state.ctx, u);
    const [row] = await confirmationsOf(u);
    expect(row).toMatchObject({ idHash: hashConfirmationId(p.confirmation_id), userId: u, totalPaise: 30_000, status: "ACTIVE" });
    expect(row!.cartHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(p.confirmation_id);
  });

  dbIt("ids are unique per preview", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) ids.add((await previewOrder(state.ctx, u)).confirmation_id);
    expect(ids.size).toBe(5);
  });

  dbIt("a new preview replaces the old active one: exactly one ACTIVE per user", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const first = await previewOrder(state.ctx, u);
    const second = await previewOrder(state.ctx, u);
    expect(await statusOf(first.confirmation_id)).toBe("SUPERSEDED");
    expect(await statusOf(second.confirmation_id)).toBe("ACTIVE");
    expect((await confirmationsOf(u)).filter((c) => c.status === "ACTIVE")).toHaveLength(1);
  });

  dbIt("any cart edit makes the active confirmation STALE (add, remove, clear)", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const a = await previewOrder(state.ctx, u);
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    expect(await statusOf(a.confirmation_id)).toBe("STALE");

    const b = await previewOrder(state.ctx, u);
    await removeFromCart(state.ctx, u, "DTEST02");
    expect(await statusOf(b.confirmation_id)).toBe("STALE");

    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const c = await previewOrder(state.ctx, u);
    await clearCart(state.ctx, u);
    expect(await statusOf(c.confirmation_id)).toBe("STALE");
  });

  dbIt("a cart with violations gets no confirmation id; the violations come back in the error", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST03", quantity: 1 });
    await state.db.update(users).set({ allergens: ["dairy"] }).where(eq(users.id, u));
    const err = await domainError(previewOrder(state.ctx, u));
    expect(err.code).toBe("ALLERGEN_CONFLICT");
    expect(err.details.violations).toEqual([expect.objectContaining({ code: "ALLERGEN", dish_id: "DTEST03", allergen: "dairy" })]);
    expect(await confirmationsOf(u)).toEqual([]);
  });

  dbIt("a restaurant that closed after the add is RESTAURANT_CLOSED at preview", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    await setRestaurantOpen(state.db, "RTEST1", false);
    expect((await domainError(previewOrder(state.ctx, u))).code).toBe("RESTAURANT_CLOSED");
  });

  dbIt("a preview whose cart has violations also retires the previous active id", async () => {
    const u = await createUser();
    await addToCart(state.ctx, u, { dishId: "DTEST03", quantity: 1 });
    const ok = await previewOrder(state.ctx, u);
    await state.db.update(users).set({ allergens: ["dairy"] }).where(eq(users.id, u));
    await domainError(previewOrder(state.ctx, u));
    expect(await statusOf(ok.confirmation_id)).toBe("SUPERSEDED");
  });

  dbIt("above Rs 2,000 the preview lists HIGH_VALUE (3 x Rs 800 = Rs 2,400)", async () => {
    const u = await createUser({ budgetPaise: 500_000 });
    await addToCart(state.ctx, u, { dishId: "DTEST03", quantity: 3 });
    const p = await previewOrder(state.ctx, u);
    expect(p.total_rupees).toBe(2400);
    expect(p.required_acknowledgements).toEqual(["HIGH_VALUE"]);
    const [row] = await state.db.select().from(confirmations).where(and(eq(confirmations.userId, u), eq(confirmations.status, "ACTIVE")));
    expect(row!.requiredAcks).toEqual(["HIGH_VALUE"]);
  });

  dbIt("over budget is a warning only: the preview still issues an id", async () => {
    const u = await createUser({ budgetPaise: 20_000 });
    await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
    const p = await previewOrder(state.ctx, u);
    expect(p.confirmation_id).toBeTruthy();
    expect(p.warnings.map((w) => w.code)).toEqual(["OVER_BUDGET"]);
    expect(p.required_acknowledgements).toEqual([]);
  });

  dbIt("an out-of-city cart previews with the OUT_OF_CITY warning", async () => {
    const u = await createUser({ city: "Bengaluru" });
    await addToCart(state.ctx, u, { dishId: "DTEST21", quantity: 1 });
    const p = await previewOrder(state.ctx, u);
    expect(p.deliverable).toBe(false);
    expect(p.warnings.map((w) => w.code)).toContain("OUT_OF_CITY");
  });
});
