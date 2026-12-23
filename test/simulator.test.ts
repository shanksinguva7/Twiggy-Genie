import { describe, expect, it } from "vitest";
import { DEFAULT_SIM_SPEED, LIFECYCLE, SIM_STAGE_MINUTES, simulateOrder } from "../src/services/simulator";

const placedAt = new Date("2026-12-24T12:00:00.000Z");
const at = (realMinutes: number) => new Date(placedAt.getTime() + realMinutes * 60_000);
const order = (o: Partial<Parameters<typeof simulateOrder>[0]> = {}) => ({ placedAt, prepMinutes: 20, travelMinutes: 15, cancelledAt: null, ...o });

describe("simulateOrder (pure)", () => {
  it("the constants are named in one place", () => {
    expect(LIFECYCLE).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    expect(SIM_STAGE_MINUTES).toEqual({ accepted: 1, preparing: 2 });
    expect(DEFAULT_SIM_SPEED).toBe(12);
  });

  it("speed 1 is real time: ACCEPTED at 1 min, PREPARING at 2, OUT_FOR_DELIVERY at prep, DELIVERED at prep + travel", () => {
    const o = order();
    expect(simulateOrder(o, at(0), 1).status).toBe("PLACED");
    expect(simulateOrder(o, at(0.99), 1).status).toBe("PLACED");
    expect(simulateOrder(o, at(1), 1).status).toBe("ACCEPTED");
    expect(simulateOrder(o, at(2), 1).status).toBe("PREPARING");
    expect(simulateOrder(o, at(19.9), 1).status).toBe("PREPARING");
    expect(simulateOrder(o, at(20), 1).status).toBe("OUT_FOR_DELIVERY");
    expect(simulateOrder(o, at(34.9), 1).status).toBe("OUT_FOR_DELIVERY");
    expect(simulateOrder(o, at(35), 1).status).toBe("DELIVERED");
    expect(simulateOrder(o, at(500), 1).status).toBe("DELIVERED");
  });

  it("delivery lands exactly at the quoted ETA (prep + travel), so the promise and the simulation agree", () => {
    const s = simulateOrder(order(), at(0), 1);
    expect(s.expectedDeliveryAt).toEqual(at(35));
  });

  it("history lists every status reached, with its time", () => {
    expect(simulateOrder(order(), at(21), 1).history).toEqual([
      { status: "PLACED", at: at(0) },
      { status: "ACCEPTED", at: at(1) },
      { status: "PREPARING", at: at(2) },
      { status: "OUT_FOR_DELIVERY", at: at(20) },
    ]);
  });

  it("SIM_SPEED compresses time: at the default speed a typical 39-minute ETA finishes in about 3.25 real minutes", () => {
    const o = order({ prepMinutes: 20, travelMinutes: 19 });
    expect(simulateOrder(o, at(3.2), DEFAULT_SIM_SPEED).status).toBe("OUT_FOR_DELIVERY");
    expect(simulateOrder(o, at(3.25), DEFAULT_SIM_SPEED).status).toBe("DELIVERED");
    // The dataset's range (prep 10-30, travel 6-30 min) finishes in 1.3 to 5 real minutes.
    expect(simulateOrder(order({ prepMinutes: 10, travelMinutes: 6 }), at(16 / 12), DEFAULT_SIM_SPEED).status).toBe("DELIVERED");
    expect(simulateOrder(order({ prepMinutes: 30, travelMinutes: 30 }), at(5), DEFAULT_SIM_SPEED).status).toBe("DELIVERED");
  });

  it("remaining time counts down in ETA minutes and real seconds, and is 0 once delivered", () => {
    const o = order();
    expect(simulateOrder(o, at(0), 1)).toMatchObject({ remainingMinutes: 35, remainingRealSeconds: 2100 });
    expect(simulateOrder(o, at(10.5), 1)).toMatchObject({ remainingMinutes: 25, remainingRealSeconds: 1470 });
    expect(simulateOrder(o, at(1), 12)).toMatchObject({ remainingMinutes: 23, remainingRealSeconds: 115 });
    expect(simulateOrder(o, at(40), 1)).toMatchObject({ remainingMinutes: 0, remainingRealSeconds: 0 });
  });

  it("the status never goes backwards as time passes", () => {
    const o = order({ prepMinutes: 12, travelMinutes: 9 });
    let last = -1;
    for (let m = 0; m <= 30; m += 0.25) {
      const i = LIFECYCLE.indexOf(simulateOrder(o, at(m), 1).status as (typeof LIFECYCLE)[number]);
      expect(i).toBeGreaterThanOrEqual(last);
      last = i;
    }
  });

  it("a cancelled order stays CANCELLED: history up to the cancel, then CANCELLED", () => {
    const o = order({ cancelledAt: at(1.5) });
    const s = simulateOrder(o, at(100), 1);
    expect(s.status).toBe("CANCELLED");
    expect(s.history).toEqual([
      { status: "PLACED", at: at(0) },
      { status: "ACCEPTED", at: at(1) },
      { status: "CANCELLED", at: at(1.5) },
    ]);
    expect(s).toMatchObject({ remainingMinutes: 0, remainingRealSeconds: 0 });
  });

  it("very short prep still keeps PREPARING after ACCEPTED", () => {
    const s = simulateOrder(order({ prepMinutes: 1, travelMinutes: 5 }), at(100), 1);
    const times = s.history.map((h) => h.at.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(s.history.map((h) => h.status)).toEqual(LIFECYCLE);
  });

  it("rejects a speed that isn't a positive number", () => {
    for (const speed of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => simulateOrder(order(), at(0), speed)).toThrow(RangeError);
  });
});
