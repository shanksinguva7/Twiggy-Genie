import { and, asc, desc, eq } from "drizzle-orm";
import { untrusted, type UntrustedText } from "../catalogue/text";
import { orderEvents, orderItems, orders, restaurants } from "../db/schema";
import type { Executor, ServiceContext, Tx } from "./context";
import { DomainError } from "./errors";
import { simulateOrder } from "./simulator";

// Reading orders. An order is only ever visible to its own user: any other id, including
// another user's, is NOT_FOUND (PLAN: never FORBIDDEN, so ids don't leak).

export type OrderStatus = (typeof orders.$inferSelect)["status"];
export type OrderRow = typeof orders.$inferSelect;

export type OrderView = {
  order_id: string;
  status: OrderStatus;
  restaurant: { id: string; name: UntrustedText; city: string };
  lines: { dish_id: string; name: UntrustedText; quantity: number; unit_price_rupees: number; unit_price_paise: number; line_total_rupees: number; line_total_paise: number }[];
  total_rupees: number;
  total_paise: number;
  placed_at: string;
  eta: { minutes: number; prep: number; travel: number };
  deliverable: boolean;
  history: { status: OrderStatus; at: string }[];
};

const rupees = (paise: number) => paise / 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function findOwnOrder(ex: Executor, userId: string, orderId: string, lock = false): Promise<OrderRow> {
  if (!UUID_RE.test(orderId)) throw new DomainError("NOT_FOUND", "No such order");
  const q = ex.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.userId, userId))).limit(1);
  const [order] = lock ? await q.for("update") : await q;
  if (!order) throw new DomainError("NOT_FOUND", "No such order");
  return order;
}

export type TrackedOrder = OrderView & {
  expected_delivery_at: string;
  // In the order's ETA minutes; remaining_seconds is real time (SIM_SPEED applied).
  remaining_minutes: number;
  remaining_seconds: number;
  cancellable: boolean;
  sim_speed: number;
};

const CANCELLABLE: readonly OrderStatus[] = ["PLACED", "ACCEPTED"];
const RANK: Record<OrderStatus, number> = { PLACED: 0, ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: 3, DELIVERED: 4, CANCELLED: 5 };

const simulate = (ctx: ServiceContext, o: OrderRow) =>
  simulateOrder({ placedAt: o.placedAt, prepMinutes: o.prepMinutes, travelMinutes: o.travelMinutes, cancelledAt: o.cancelledAt }, ctx.clock(), ctx.simSpeed);

// Brings the stored status up to the simulated one and records the events reached.
// Never moves a status backwards (e.g. if SIM_SPEED was lowered since).
async function advance(ctx: ServiceContext, tx: Tx, order: OrderRow): Promise<OrderRow> {
  const sim = simulate(ctx, order);
  if (RANK[sim.status] <= RANK[order.status]) return order;
  await tx.update(orders).set({ status: sim.status }).where(eq(orders.id, order.id));
  await tx
    .insert(orderEvents)
    .values(sim.history.map((h) => ({ orderId: order.id, status: h.status, at: h.at })))
    .onConflictDoNothing();
  return { ...order, status: sim.status };
}

export async function trackedView(ctx: ServiceContext, ex: Executor, order: OrderRow): Promise<TrackedOrder> {
  const sim = simulate(ctx, order);
  const done = order.status === "DELIVERED" || order.status === "CANCELLED";
  return {
    ...(await orderView(ex, order)),
    expected_delivery_at: sim.expectedDeliveryAt.toISOString(),
    remaining_minutes: done ? 0 : sim.remainingMinutes,
    remaining_seconds: done ? 0 : sim.remainingRealSeconds,
    cancellable: CANCELLABLE.includes(order.status),
    sim_speed: ctx.simSpeed,
  };
}

// With no id, the user's latest order.
export async function trackOrder(ctx: ServiceContext, userId: string, orderId?: string | null): Promise<TrackedOrder> {
  return ctx.db.transaction(async (tx) => {
    let order: OrderRow | undefined;
    if (orderId) {
      order = await findOwnOrder(tx, userId, orderId, true);
    } else {
      [order] = await tx.select().from(orders).where(eq(orders.userId, userId)).orderBy(desc(orders.placedAt), desc(orders.id)).limit(1).for("update");
      if (!order) throw new DomainError("NOT_FOUND", "This user has no orders yet");
    }
    return trackedView(ctx, tx, await advance(ctx, tx, order));
  });
}

// Allowed while PLACED or ACCEPTED. A second cancel returns the same cancelled order with
// already_cancelled: true (PLAN: "a second cancel returns the same result").
export async function cancelOrder(ctx: ServiceContext, userId: string, orderId: string): Promise<TrackedOrder & { already_cancelled: boolean }> {
  return ctx.db.transaction(async (tx) => {
    const order = await advance(ctx, tx, await findOwnOrder(tx, userId, orderId, true));
    if (order.status === "CANCELLED") return { ...(await trackedView(ctx, tx, order)), already_cancelled: true };
    if (!CANCELLABLE.includes(order.status)) {
      throw new DomainError("CANCEL_NOT_ALLOWED", `The order is ${order.status} and can no longer be cancelled`, { status: order.status });
    }
    const now = ctx.clock();
    await tx.update(orders).set({ status: "CANCELLED", cancelledAt: now }).where(eq(orders.id, order.id));
    await tx.insert(orderEvents).values({ orderId: order.id, status: "CANCELLED", at: now }).onConflictDoNothing();
    return { ...(await trackedView(ctx, tx, { ...order, status: "CANCELLED", cancelledAt: now })), already_cancelled: false };
  });
}

export async function orderView(ex: Executor, order: OrderRow): Promise<OrderView> {
  const [restaurant] = await ex
    .select({ id: restaurants.id, name: restaurants.name, city: restaurants.city })
    .from(restaurants)
    .where(eq(restaurants.id, order.restaurantId));
  const items = await ex.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(asc(orderItems.dishId));
  const events = await ex.select().from(orderEvents).where(eq(orderEvents.orderId, order.id)).orderBy(asc(orderEvents.at));
  return {
    order_id: order.id,
    status: order.status,
    restaurant: { id: restaurant!.id, name: untrusted(restaurant!.name), city: restaurant!.city },
    lines: items.map((i) => ({
      dish_id: i.dishId,
      name: untrusted(i.name),
      quantity: i.quantity,
      unit_price_rupees: rupees(i.unitPricePaise),
      unit_price_paise: i.unitPricePaise,
      line_total_rupees: rupees(i.unitPricePaise * i.quantity),
      line_total_paise: i.unitPricePaise * i.quantity,
    })),
    total_rupees: rupees(order.totalPaise),
    total_paise: order.totalPaise,
    placed_at: order.placedAt.toISOString(),
    eta: { minutes: order.etaMinutes, prep: order.prepMinutes, travel: order.travelMinutes },
    deliverable: order.deliverable,
    history: events.map((e) => ({ status: e.status, at: e.at.toISOString() })),
  };
}
