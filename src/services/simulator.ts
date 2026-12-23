// Order lifecycle simulator, pure: the status is a function of placed_at, the clock, the
// ETA parts fixed at placement and SIM_SPEED. Nothing runs in the background, so a
// restart loses nothing; readers compute the status and persist it lazily.
//
// Simulated minutes after placement: ACCEPTED at 1, PREPARING at 2, OUT_FOR_DELIVERY when
// prep is done, DELIVERED at prep + travel. So delivery lands on the quoted ETA.

export const LIFECYCLE = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type LifecycleStatus = (typeof LIFECYCLE)[number];
export type SimStatus = LifecycleStatus | "CANCELLED";

export const SIM_STAGE_MINUTES = { accepted: 1, preparing: 2 } as const;

// Simulated minutes per real minute. 12 makes a typical order (ETA about 39 minutes)
// finish in about 3.25 real minutes; the dataset's range finishes in 1.3 to 5.
export const DEFAULT_SIM_SPEED = 12;

export type SimOrder = { placedAt: Date; prepMinutes: number; travelMinutes: number; cancelledAt: Date | null };

export type Simulation = {
  status: SimStatus;
  history: { status: SimStatus; at: Date }[];
  expectedDeliveryAt: Date;
  // In the order's own (ETA) minutes, rounded up; 0 once delivered or cancelled.
  remainingMinutes: number;
  remainingRealSeconds: number;
};

const MINUTE_MS = 60_000;

// Simulated-minute offset at which each status is reached.
function offsets(o: SimOrder): Record<LifecycleStatus, number> {
  const outForDelivery = Math.max(o.prepMinutes, SIM_STAGE_MINUTES.preparing + 1);
  return {
    PLACED: 0,
    ACCEPTED: SIM_STAGE_MINUTES.accepted,
    PREPARING: SIM_STAGE_MINUTES.preparing,
    OUT_FOR_DELIVERY: outForDelivery,
    DELIVERED: outForDelivery + o.travelMinutes,
  };
}

export function simulateOrder(order: SimOrder, now: Date, speed: number): Simulation {
  if (!Number.isFinite(speed) || speed <= 0) throw new RangeError("SIM_SPEED must be a positive number");
  const start = order.placedAt.getTime();
  const realAt = (simMinutes: number) => new Date(start + (simMinutes * MINUTE_MS) / speed);
  const off = offsets(order);
  const expectedDeliveryAt = realAt(off.DELIVERED);

  // A cancel freezes the timeline at the cancel time.
  const until = order.cancelledAt ? Math.min(now.getTime(), order.cancelledAt.getTime()) : now.getTime();
  const history: Simulation["history"] = LIFECYCLE.filter((s) => realAt(off[s]).getTime() <= until).map((s) => ({ status: s, at: realAt(off[s]) }));
  if (history.length === 0) history.push({ status: "PLACED", at: order.placedAt });

  if (order.cancelledAt && order.cancelledAt.getTime() <= now.getTime()) {
    history.push({ status: "CANCELLED", at: order.cancelledAt });
    return { status: "CANCELLED", history, expectedDeliveryAt, remainingMinutes: 0, remainingRealSeconds: 0 };
  }
  const remainingMs = Math.max(0, expectedDeliveryAt.getTime() - now.getTime());
  return {
    status: history[history.length - 1]!.status,
    history,
    expectedDeliveryAt,
    // The epsilon absorbs float noise (e.g. 23.0000000001); max(0) avoids -0.
    remainingMinutes: Math.max(0, Math.ceil((remainingMs * speed) / MINUTE_MS - 1e-9)),
    remainingRealSeconds: Math.max(0, Math.ceil(remainingMs / 1000 - 1e-9)),
  };
}
