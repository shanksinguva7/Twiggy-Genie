import { asc, eq } from "drizzle-orm";
import { describe, expect } from "vitest";
import { orderEvents, orders } from "../src/db/schema";
import { addToCart } from "../src/services/cart";
import { placeOrder, previewOrder } from "../src/services/checkout";
import { DomainError } from "../src/services/errors";
import { cancelOrder, trackOrder } from "../src/services/orders";
import { useCommerceDb } from "./helpers/commerce";

const { state, dbIt, createUser } = useCommerceDb("ORDER LIFECYCLE");
const MIN = 60_000;

async function domainError(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DomainError) return err;
    throw err;
  }
  throw new Error("expected a DomainError");
}

// DTEST02: prep 10, travel 6 (RTEST1) -> ETA 16 simulated minutes; ctx.simSpeed is 12.
async function placed(userId?: string) {
  const u = userId ?? (await createUser());
  await addToCart(state.ctx, u, { dishId: "DTEST02", quantity: 1 });
  const order = await placeOrder(state.ctx, u, { confirmationId: (await previewOrder(state.ctx, u)).confirmation_id });
  return { u, order };
}
const realMs = (simMinutes: number) => (simMinutes * MIN) / state.ctx.simSpeed;

describe("trackOrder and the lifecycle", () => {
  dbIt("a fresh order is PLACED with its ETA, expected delivery and remaining time", async () => {
    const { u, order } = await placed();
    expect(order).toMatchObject({ status: "PLACED", cancellable: true, remaining_minutes: 16, sim_speed: 12 });
    const t = await trackOrder(state.ctx, u, order.order_id);
    expect(t).toMatchObject({ order_id: order.order_id, status: "PLACED", remaining_minutes: 16, remaining_seconds: 80 });
    expect(new Date(t.expected_delivery_at).getTime() - new Date(t.placed_at).getTime()).toBe(realMs(16));
  });

  dbIt("status advances with the clock and is persisted lazily, with one event per status", async () => {
    const { u, order } = await placed();
    state.advance(realMs(2));
    expect((await trackOrder(state.ctx, u, order.order_id)).status).toBe("PREPARING");
    const [row] = await state.db.select().from(orders).where(eq(orders.id, order.order_id));
    expect(row!.status).toBe("PREPARING");

    state.advance(realMs(20));
    const done = await trackOrder(state.ctx, u, order.order_id);
    expect(done).toMatchObject({ status: "DELIVERED", remaining_minutes: 0, remaining_seconds: 0, cancellable: false });
    expect(done.history.map((h) => h.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    const events = await state.db.select().from(orderEvents).where(eq(orderEvents.orderId, order.order_id)).orderBy(asc(orderEvents.at));
    expect(events.map((e) => e.status)).toEqual(done.history.map((h) => h.status));

    // Reading again changes nothing.
    expect((await trackOrder(state.ctx, u, order.order_id)).history).toEqual(done.history);
  });

  dbIt("history timestamps are the simulated stage times, not the time of the read", async () => {
    const { u, order } = await placed();
    state.advance(realMs(100));
    const t = await trackOrder(state.ctx, u, order.order_id);
    const offsets = t.history.map((h) => (new Date(h.at).getTime() - new Date(t.placed_at).getTime()) / realMs(1));
    expect(offsets.map((x) => Math.round(x * 1000) / 1000)).toEqual([0, 1, 2, 10, 16]);
  });

  dbIt("without an id, trackOrder returns the user's latest order; with none it is NOT_FOUND", async () => {
    const u = await createUser();
    expect((await domainError(trackOrder(state.ctx, u))).code).toBe("NOT_FOUND");
    await placed(u);
    state.advance(1000);
    const { order: second } = await placed(u);
    expect((await trackOrder(state.ctx, u)).order_id).toBe(second.order_id);
  });

  dbIt("another user's order id, or a malformed id, is NOT_FOUND for tracking and cancelling", async () => {
    const { order } = await placed();
    const other = await createUser();
    for (const id of [order.order_id, "not-a-uuid", "00000000-0000-0000-0000-000000000000"]) {
      expect((await domainError(trackOrder(state.ctx, other, id))).code, id).toBe("NOT_FOUND");
      expect((await domainError(cancelOrder(state.ctx, other, id))).code, id).toBe("NOT_FOUND");
    }
  });
});

describe("cancelOrder", () => {
  dbIt("allowed while PLACED: the order becomes CANCELLED and stays that way", async () => {
    const { u, order } = await placed();
    const c = await cancelOrder(state.ctx, u, order.order_id);
    expect(c).toMatchObject({ status: "CANCELLED", cancellable: false, already_cancelled: false, remaining_minutes: 0 });
    state.advance(realMs(100));
    const t = await trackOrder(state.ctx, u, order.order_id);
    expect(t.status).toBe("CANCELLED");
    expect(t.history.map((h) => h.status)).toEqual(["PLACED", "CANCELLED"]);
  });

  dbIt("allowed while ACCEPTED", async () => {
    const { u, order } = await placed();
    state.advance(realMs(1.5));
    const c = await cancelOrder(state.ctx, u, order.order_id);
    expect(c.status).toBe("CANCELLED");
    expect(c.history.map((h) => h.status)).toEqual(["PLACED", "ACCEPTED", "CANCELLED"]);
  });

  dbIt("from PREPARING on it is CANCEL_NOT_ALLOWED with the current status, and nothing changes", async () => {
    const { u, order } = await placed();
    state.advance(realMs(2));
    const err = await domainError(cancelOrder(state.ctx, u, order.order_id));
    expect(err.code).toBe("CANCEL_NOT_ALLOWED");
    expect(err.details).toEqual({ status: "PREPARING" });
    state.advance(realMs(50));
    const err2 = await domainError(cancelOrder(state.ctx, u, order.order_id));
    expect(err2.details).toEqual({ status: "DELIVERED" });
    expect((await trackOrder(state.ctx, u, order.order_id)).status).toBe("DELIVERED");
  });

  dbIt("cancelling twice returns the same cancelled order, flagged already_cancelled (PLAN: same result)", async () => {
    const { u, order } = await placed();
    const first = await cancelOrder(state.ctx, u, order.order_id);
    state.advance(5000);
    const second = await cancelOrder(state.ctx, u, order.order_id);
    expect(second).toMatchObject({ status: "CANCELLED", already_cancelled: true });
    expect(second.history).toEqual(first.history);
  });
});
