import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import { cartItems, carts, confirmations, orderEvents, orderItems, orders } from "../db/schema";
import type { Ack } from "../policy";
import { buildCartView, etaOut, loadCartState, loadProfile, lockCart, summariseCart, violationsOut, type CartView } from "./cart";
import type { Executor, ServiceContext } from "./context";
import { DomainError, errorCodeForViolations } from "./errors";
import { trackedView, type TrackedOrder } from "./orders";

// Preview and confirmation (PLAN "Confirmation"): a server-issued, random, single-use id,
// bound to the user, the exact cart and its total, valid for 10 minutes.

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const CONFIRMATION_RE = /^cnf_[A-Za-z0-9_-]{43}$/;

export const generateConfirmationId = () => `cnf_${randomBytes(32).toString("base64url")}`;
export const hashConfirmationId = (id: string) => createHash("sha256").update(id, "utf8").digest("hex");
export const isWellFormedConfirmationId = (id: string) => CONFIRMATION_RE.test(id);

export type Preview = Omit<CartView, "ok" | "violations"> & {
  confirmation_id: string;
  expires_at: string;
  required_acknowledgements: Ack[];
};

// Any previous ACTIVE confirmation is retired first (SUPERSEDED), whether or not this
// preview succeeds. A cart with violations gets no id: the violations come back as the
// error. Warnings (over budget, out of city, unknown allergen) never block.
export async function previewOrder(ctx: ServiceContext, userId: string): Promise<Preview> {
  const outcome = await ctx.db.transaction(async (tx) => {
    const profile = await loadProfile(tx, userId);
    await lockCart(tx, userId);
    await tx
      .update(confirmations)
      .set({ status: "SUPERSEDED" })
      .where(and(eq(confirmations.userId, userId), eq(confirmations.status, "ACTIVE")));

    const state = await loadCartState(tx, userId);
    if (state.lines.length === 0) return { error: new DomainError("CART_EMPTY", "The cart is empty") };
    const summary = summariseCart(profile, state);
    if (!summary.check.ok) {
      const codes = summary.check.violations.map((v) => v.code);
      return {
        error: new DomainError(errorCodeForViolations(codes), `The cart can't be ordered: ${summary.check.violations.map((v) => v.message).join("; ")}`, {
          violations: violationsOut(summary.check.violations),
        }),
      };
    }

    const confirmationId = generateConfirmationId();
    const now = ctx.clock();
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);
    await tx.insert(confirmations).values({
      idHash: hashConfirmationId(confirmationId),
      userId,
      cartHash: summary.hash,
      totalPaise: summary.check.totalPaise,
      requiredAcks: summary.check.requiredAcks,
      createdAt: now,
      expiresAt,
    });
    const { ok: _ok, violations: _violations, ...view } = buildCartView(profile, state);
    return { preview: { ...view, eta: etaOut(summary.eta), confirmation_id: confirmationId, expires_at: expiresAt.toISOString() } };
  });
  if ("error" in outcome) throw outcome.error;
  return outcome.preview;
}

// The atomic consume: one conditional UPDATE that succeeds only for this user's ACTIVE,
// unexpired confirmation bound to exactly this cart and total. placeOrder checks the same
// things first to give a precise error; this is the layer that holds under races.
export async function consumeConfirmation(
  ex: Executor,
  c: { id: string; userId: string; cartHash: string; totalPaise: number; now: Date },
): Promise<boolean> {
  const rows = await ex
    .update(confirmations)
    .set({ status: "USED", usedAt: c.now })
    .where(
      and(
        eq(confirmations.id, c.id),
        eq(confirmations.status, "ACTIVE"),
        gt(confirmations.expiresAt, c.now),
        eq(confirmations.userId, c.userId),
        eq(confirmations.cartHash, c.cartHash),
        eq(confirmations.totalPaise, c.totalPaise),
      ),
    )
    .returning({ id: confirmations.id });
  return rows.length === 1;
}

export type PlaceOrderInput ={ confirmationId?: string | null; acknowledgements?: readonly string[] | null };
export type PlacedOrder = TrackedOrder & { warnings: CartView["warnings"]; idempotent_replay: boolean };

// One transaction, holding the cart lock (so parallel calls serialise):
//   look up the confirmation -> check owner, state, expiry -> re-check the cart against the
//   current profile, restaurant and prices -> check acknowledgements -> consume it with one
//   conditional UPDATE -> create the order -> clear the cart.
// Any failure throws before the UPDATE commits, so nothing is consumed.
// A used id replays the order it placed (idempotent_replay: true), whatever the cart,
// clock or acknowledgements are now: a retry never creates a second order. The replay
// has no warnings, because the cart they described is gone.
export async function placeOrder(ctx: ServiceContext, userId: string, input: PlaceOrderInput): Promise<PlacedOrder> {
  const rawId = (input.confirmationId ?? "").trim();
  if (!rawId) throw new DomainError("CONFIRMATION_REQUIRED", "A confirmation id from preview_order is required");
  if (!isWellFormedConfirmationId(rawId)) throw new DomainError("CONFIRMATION_INVALID", "Unknown confirmation id");
  const acks = new Set(input.acknowledgements ?? []);

  const placed = await ctx.db.transaction(async (tx) => {
    const now = ctx.clock();
    await lockCart(tx, userId);
    const [conf] = await tx.select().from(confirmations).where(eq(confirmations.idHash, hashConfirmationId(rawId))).for("update");
    // Another user's id is indistinguishable from an unknown one.
    if (!conf || conf.userId !== userId) throw new DomainError("CONFIRMATION_INVALID", "Unknown confirmation id");
    if (conf.status === "USED") {
      const [order] = await tx.select().from(orders).where(eq(orders.confirmationId, conf.id));
      if (!order) throw new DomainError("CONFIRMATION_USED", "This confirmation was already used to place an order", { order_id: null });
      return { order, warnings: [], replay: true };
    }
    if (conf.status !== "ACTIVE") throw new DomainError("CONFIRMATION_STALE", "The cart changed or a newer preview exists since this confirmation");
    if (conf.expiresAt.getTime() <= now.getTime()) throw new DomainError("CONFIRMATION_EXPIRED", "This confirmation has expired");

    const profile = await loadProfile(tx, userId);
    const state = await loadCartState(tx, userId);
    const summary = summariseCart(profile, state);
    if (state.lines.length === 0 || summary.hash !== conf.cartHash || summary.check.totalPaise !== conf.totalPaise) {
      throw new DomainError("CONFIRMATION_STALE", "The cart or its prices changed since this confirmation");
    }
    if (!summary.check.ok) {
      const codes = summary.check.violations.map((v) => v.code);
      throw new DomainError(errorCodeForViolations(codes), `The order can't be placed: ${summary.check.violations.map((v) => v.message).join("; ")}`, {
        violations: violationsOut(summary.check.violations),
      });
    }
    const missing = summary.check.requiredAcks.filter((a) => !acks.has(a));
    if (missing.length > 0) {
      throw new DomainError("ACK_REQUIRED", `Total ₹${summary.check.totalPaise / 100} is above ₹2,000 and needs the user's explicit acknowledgement`, {
        required_acknowledgements: summary.check.requiredAcks,
        missing,
        total_rupees: summary.check.totalPaise / 100,
      });
    }

    const consumed = await consumeConfirmation(tx, { id: conf.id, userId, cartHash: summary.hash, totalPaise: summary.check.totalPaise, now });
    if (!consumed) throw new DomainError("CONFIRMATION_USED", "This confirmation was already used to place an order", { order_id: null });

    const restaurant = state.restaurant!;
    const eta = summary.eta;
    const [order] = await tx
      .insert(orders)
      .values({
        userId,
        restaurantId: restaurant.id,
        confirmationId: conf.id,
        totalPaise: summary.check.totalPaise,
        prepMinutes: eta?.breakdown.prep ?? Math.max(...state.lines.map((l) => l.dish.prepMinutes)),
        travelMinutes: eta?.breakdown.travel ?? 0,
        etaMinutes: eta?.minutes ?? Math.max(...state.lines.map((l) => l.dish.prepMinutes)),
        deliverable: summary.deliverable,
        placedAt: now,
      })
      .returning();
    await tx.insert(orderItems).values(
      state.lines.map((l) => ({ orderId: order!.id, dishId: l.dish.id, name: l.dish.name, unitPricePaise: l.dish.pricePaise, quantity: l.quantity })),
    );
    await tx.insert(orderEvents).values({ orderId: order!.id, status: "PLACED", at: now });
    await tx.delete(cartItems).where(eq(cartItems.userId, userId));
    await tx.update(carts).set({ restaurantId: null, updatedAt: now }).where(eq(carts.userId, userId));
    return { order: order!, warnings: summary.warnings, replay: false };
  });

  return { ...(await trackedView(ctx, ctx.db, placed.order)), warnings: placed.warnings, idempotent_replay: placed.replay };
}
