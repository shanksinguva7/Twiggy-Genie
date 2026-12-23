import { and, asc, eq } from "drizzle-orm";
import { untrusted, type UntrustedText } from "../catalogue/text";
import { orderEvents, orderItems, orders, restaurants } from "../db/schema";
import type { Executor } from "./context";
import { DomainError } from "./errors";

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
