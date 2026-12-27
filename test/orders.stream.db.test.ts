import { afterAll, beforeAll, describe, expect } from "vitest";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth/tokens";
import { useCommerceDb } from "./helpers/commerce";
import { startServer, type TestServer } from "./helpers/http";

// G3: the order's status pushed over server-sent events, driven by the injected clock,
// against the LOCAL Postgres. The stream re-reads the order every 20 ms here.

const { state, dbIt, createUser } = useCommerceDb("ORDER STREAM");
let srv: TestServer | undefined;

beforeAll(async () => {
  if (!state.db) return;
  srv = await startServer(createApp({ checkDb: async () => true, db: state.db, clock: state.clock, simSpeed: 12, orderStream: { pollMs: 20, heartbeatMs: 30 } }));
});
afterAll(async () => {
  await srv?.close();
});

async function tokenFor() {
  const id = await createUser({ diet: "veg" });
  return createAuth({ db: state.db, clock: state.clock }).issueToken(id);
}
const call = async (token: string, method: string, path: string, body?: unknown) => {
  const r = await srv!.fetch(`/api${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
};
async function placeOrder(token: string) {
  await call(token, "POST", "/cart/items", { dish_id: "DTEST02", quantity: 1 });
  const p = await call(token, "POST", "/cart/preview");
  return (await call(token, "POST", "/orders", { confirmation_id: p.body.confirmation_id })).body.order_id as string;
}

type Event = { event: string; data: any };
// Opens the stream and reads events; onEvent may move the clock. Ends when the server closes it.
async function stream(token: string, orderId: string, onEvent: (e: Event, all: Event[]) => void = () => {}) {
  const res = await srv!.fetch(`/api/orders/${orderId}/events`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  const events: Event[] = [];
  let heartbeats = 0;
  if (res.status !== 200) return { res, events, heartbeats, body: await res.json() };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      if (block.startsWith(": heartbeat")) {
        heartbeats++;
        continue;
      }
      const event = /^event: (.+)$/m.exec(block)?.[1] ?? "message";
      const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? "null");
      events.push({ event, data });
      onEvent({ event, data }, events);
    }
  }
  return { res, events, heartbeats, body: null };
}

describe("live order tracking (G3)", () => {
  dbIt("pushes each status change in order, with heartbeats, and ends at DELIVERED", async () => {
    const token = await tokenFor();
    const orderId = await placeOrder(token);
    let ticks = 0;
    const clockTicker = setInterval(() => {
      // A simulated minute is 5 real seconds at SIM_SPEED 12: step the clock 30 s at a time,
      // so statuses are often skipped between two reads; the stream still sends each one.
      state.advance(30_000);
      ticks++;
    }, 40);
    try {
      const { res, events, heartbeats } = await stream(token, orderId);
      expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
      const statuses = events.filter((e) => e.event === "status").map((e) => e.data.status);
      expect(statuses).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
      expect(events.at(-1)).toEqual({ event: "end", data: { status: "DELIVERED" } });
      expect(events[0]!.data).toMatchObject({ order_id: orderId, status: "PLACED", restaurant: "Test Kitchen One" });
      expect(heartbeats).toBeGreaterThan(0);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(clockTicker);
    }
  });

  dbIt("a reload resumes from the current status, and a cancelled order ends the stream", async () => {
    const token = await tokenFor();
    const orderId = await placeOrder(token);
    state.advance(12_000); // 2.4 simulated minutes: PREPARING
    const resumed = await stream(token, orderId, (e) => {
      if (e.event === "status") state.advance(24 * 60 * 60_000 - 60_000);
    });
    // The history so far comes first (PLACED, ACCEPTED, PREPARING), then the rest.
    expect(resumed.events.filter((e) => e.event === "status").map((e) => e.data.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    expect(resumed.events.at(-1)).toEqual({ event: "end", data: { status: "DELIVERED" } });

    const other = await tokenFor();
    const cancelled = await placeOrder(other);
    expect((await call(other, "POST", `/orders/${cancelled}/cancel`)).status).toBe(200);
    const done = await stream(other, cancelled);
    expect(done.events.map((e) => [e.event, e.data.status])).toEqual([["status", "PLACED"], ["status", "CANCELLED"], ["end", "CANCELLED"]]);
  });

  dbIt("only the user's own order, with the token in the header: never another user's, never a token in the URL", async () => {
    const owner = await tokenFor();
    const orderId = await placeOrder(owner);
    const stranger = await tokenFor();
    const theirs = await stream(stranger, orderId);
    expect(theirs.res.status).toBe(404);
    expect(theirs.events).toEqual([]);
    const noHeader = await srv!.fetch(`/api/orders/${orderId}/events?token=${encodeURIComponent(owner)}&access_token=${encodeURIComponent(owner)}`);
    expect(noHeader.status).toBe(401);
    // The owner's order runs to the end for the cleanup.
    state.advance(24 * 60 * 60_000 - 60_000);
    expect((await stream(owner, orderId)).events.at(-1)!.event).toBe("end");
  });
});
