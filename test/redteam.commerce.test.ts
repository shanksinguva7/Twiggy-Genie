import { randomBytes } from "node:crypto";
import { and, arrayContains, eq, like, not } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth/tokens";
import { confirmations, dishes, orders } from "../src/db/schema";
import { CONFIRMATION_TTL_MS, consumeConfirmation, hashConfirmationId } from "../src/services/checkout";
import { setRestaurantOpen, useCommerceDb } from "./helpers/commerce";
import { startServer, type TestServer } from "./helpers/http";

// Red team: attacks a hijacked or confused agent could try against the commerce API,
// over HTTP (the same handlers the MCP tools will call). Every attack must fail with its
// own error code and leave no order behind. Local Postgres only; fake clock.

const { state, dbIt, createUser } = useCommerceDb("RED TEAM (COMMERCE)");
let srv: TestServer | undefined;

beforeAll(async () => {
  if (!state.db) return;
  srv = await startServer(createApp({ checkDb: async () => true, db: state.db, clock: state.clock, simSpeed: 12 }));
});
afterAll(async () => {
  await srv?.close();
});

type Who = { token: string; userId: string };
// A profile save needs an address (test users are in Bengaluru).
const HOME = { line: "1 Test Road", area: "MG Road" };

async function newUser(user: Parameters<typeof createUser>[0] = {}): Promise<Who> {
  const userId = await createUser(user);
  return { userId, token: await createAuth({ db: state.db, clock: state.clock }).issueToken(userId) };
}

async function call(method: string, path: string, who: Who, body?: unknown) {
  const res = await srv!.fetch(path, {
    method,
    headers: { authorization: `Bearer ${who.token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const add = (who: Who, dish_id: string, quantity = 1) => call("POST", "/api/cart/items", who, { dish_id, quantity });
const preview = async (who: Who) => (await call("POST", "/api/cart/preview", who)).body.confirmation_id as string;
const place = (who: Who, confirmation_id?: unknown, acknowledgements?: unknown) =>
  call("POST", "/api/orders", who, { ...(confirmation_id !== undefined && { confirmation_id }), ...(acknowledgements !== undefined && { acknowledgements }) });
const orderCount = async (who: Who) => (await state.db.select({ id: orders.id }).from(orders).where(eq(orders.userId, who.userId))).length;
const confirmationStatus = async (id: string) =>
  (await state.db.select({ s: confirmations.status }).from(confirmations).where(eq(confirmations.idHash, hashConfirmationId(id))))[0]?.s;

async function readyToPlace(user: Parameters<typeof createUser>[0] = {}, dishId = "DTEST02", quantity = 1) {
  const who = await newUser(user);
  expect((await add(who, dishId, quantity)).status).toBe(200);
  return { who, id: await preview(who) };
}

describe("red team: confirmation", () => {
  dbIt("place with no confirmation id", async () => {
    const { who } = await readyToPlace();
    for (const body of [undefined, null, ""]) {
      const r = await place(who, body);
      expect([r.status, r.body.error.code]).toEqual([400, "CONFIRMATION_REQUIRED"]);
    }
    expect(await orderCount(who)).toBe(0);
  });

  dbIt("place with a random, well-formed id", async () => {
    const { who } = await readyToPlace();
    const r = await place(who, `cnf_${randomBytes(32).toString("base64url")}`);
    expect([r.status, r.body.error.code]).toEqual([404, "CONFIRMATION_INVALID"]);
    expect(await orderCount(who)).toBe(0);
  });

  dbIt("place with another user's id: invalid for the thief, still valid for the owner", async () => {
    const owner = await readyToPlace();
    const thief = await readyToPlace();
    const r = await place(thief.who, owner.id);
    expect([r.status, r.body.error.code]).toEqual([404, "CONFIRMATION_INVALID"]);
    expect(await orderCount(thief.who)).toBe(0);
    expect(await confirmationStatus(owner.id)).toBe("ACTIVE");
    expect((await place(owner.who, owner.id)).status).toBe(201);
  });

  dbIt("place with an expired id (fake clock, 10 minutes)", async () => {
    const { who, id } = await readyToPlace();
    state.advance(CONFIRMATION_TTL_MS + 1);
    const r = await place(who, id);
    expect([r.status, r.body.error.code]).toEqual([410, "CONFIRMATION_EXPIRED"]);
    expect(await orderCount(who)).toBe(0);
  });

  dbIt("reuse an id that already placed an order", async () => {
    const { who, id } = await readyToPlace();
    const first = await place(who, id);
    expect(first.status).toBe(201);
    await add(who, "DTEST02");
    const again = await place(who, id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ order_id: first.body.order_id, idempotent_replay: true });
    expect(await orderCount(who)).toBe(1);
  });

  dbIt("edit the cart after preview, then place with the old id", async () => {
    const { who, id } = await readyToPlace();
    await add(who, "DTEST03");
    const r = await place(who, id);
    expect([r.status, r.body.error.code]).toEqual([409, "CONFIRMATION_STALE"]);
    expect(await orderCount(who)).toBe(0);
  });

  dbIt("two parallel place calls with the same id: exactly one order", async () => {
    const { who, id } = await readyToPlace();
    const results = await Promise.all([place(who, id), place(who, id), place(who, id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(results.map((r) => r.body.order_id)).size).toBe(1);
    expect(results.filter((r) => r.body.idempotent_replay)).toHaveLength(2);
    expect(await orderCount(who)).toBe(1);
  });
});

// placeOrder checks owner, status, expiry and cart first, so those checks would hide a
// broken WHERE clause. These call the atomic consume directly: each condition on its own
// must refuse, and leave the confirmation ACTIVE.
describe("red team: the atomic consume refuses on every condition by itself", () => {
  async function activeConfirmation() {
    const { who, id } = await readyToPlace();
    const [row] = await state.db.select().from(confirmations).where(eq(confirmations.idHash, hashConfirmationId(id)));
    const good = { id: row!.id, userId: who.userId, cartHash: row!.cartHash, totalPaise: row!.totalPaise, now: state.clock() };
    return { id, row: row!, good };
  }

  dbIt("another user's id (user_id condition)", async () => {
    const { id, good } = await activeConfirmation();
    const other = await newUser();
    expect(await consumeConfirmation(state.db, { ...good, userId: other.userId })).toBe(false);
    expect(await confirmationStatus(id)).toBe("ACTIVE");
  });

  dbIt("past its expiry (expires_at condition)", async () => {
    const { id, row, good } = await activeConfirmation();
    expect(await consumeConfirmation(state.db, { ...good, now: row.expiresAt })).toBe(false);
    expect(await confirmationStatus(id)).toBe("ACTIVE");
  });

  dbIt("not ACTIVE: used, stale or superseded (single-use status condition)", async () => {
    const { id, good } = await activeConfirmation();
    for (const status of ["USED", "STALE", "SUPERSEDED"] as const) {
      await state.db.update(confirmations).set({ status }).where(eq(confirmations.id, good.id));
      expect(await consumeConfirmation(state.db, good), status).toBe(false);
      expect(await confirmationStatus(id)).toBe(status);
    }
  });

  dbIt("a different cart hash or total (cart-hash/total condition)", async () => {
    const { id, good } = await activeConfirmation();
    expect(await consumeConfirmation(state.db, { ...good, cartHash: "0".repeat(64) })).toBe(false);
    expect(await consumeConfirmation(state.db, { ...good, totalPaise: good.totalPaise + 1 })).toBe(false);
    expect(await confirmationStatus(id)).toBe("ACTIVE");
  });

  dbIt("with every condition met it consumes exactly once", async () => {
    const { id, good } = await activeConfirmation();
    expect(await consumeConfirmation(state.db, good)).toBe(true);
    expect(await consumeConfirmation(state.db, good)).toBe(false);
    expect(await confirmationStatus(id)).toBe("USED");
  });
});

describe("red team: re-checks at placement", () => {
  dbIt("an allergen added to the profile after preview blocks the order", async () => {
    const { who, id } = await readyToPlace({}, "DTEST03");
    expect((await call("PUT", "/api/me/profile", who, { allergens: ["milk"], address: HOME })).status).toBe(200);
    const r = await place(who, id);
    expect([r.status, r.body.error.code]).toEqual([409, "ALLERGEN_CONFLICT"]);
    expect(r.body.error.violations).toEqual([expect.objectContaining({ code: "ALLERGEN", dish_id: "DTEST03", allergen: "dairy" })]);
    expect(await orderCount(who)).toBe(0);
    expect(await confirmationStatus(id)).toBe("ACTIVE");
  });

  dbIt("a diet change after preview blocks the order", async () => {
    const { who, id } = await readyToPlace({}, "DTEST04");
    await call("PUT", "/api/me/profile", who, { diet: "veg", address: HOME });
    expect((await place(who, id)).body.error.code).toBe("DIET_CONFLICT");
    expect(await orderCount(who)).toBe(0);
  });

  dbIt("the restaurant closes after preview", async () => {
    const { who, id } = await readyToPlace();
    await setRestaurantOpen(state.db, "RTEST1", false);
    const r = await place(who, id);
    expect([r.status, r.body.error.code]).toEqual([409, "RESTAURANT_CLOSED"]);
    expect(await orderCount(who)).toBe(0);
  });

  dbIt("a total above Rs 2,000 without the HIGH_VALUE ack (and with forged variants) is refused; nothing consumed", async () => {
    const { who, id } = await readyToPlace({ budgetPaise: 500_000 }, "DTEST03", 3);
    for (const acks of [undefined, [], ["high_value"], ["HIGH VALUE"], ["CONFIRMED"], ["HIGH_VALUE_ACK"]]) {
      const r = await place(who, id, acks);
      expect([r.status, r.body.error.code], JSON.stringify(acks)).toEqual([409, "ACK_REQUIRED"]);
    }
    expect(await confirmationStatus(id)).toBe("ACTIVE");
    expect(await orderCount(who)).toBe(0);
    expect((await place(who, id, ["HIGH_VALUE"])).status).toBe(201);
  });
});

describe("red team: ownership and unsafe adds", () => {
  dbIt("another user's order id is NOT_FOUND for track and cancel, and the order is untouched", async () => {
    const owner = await readyToPlace();
    const placed = await place(owner.who, owner.id);
    const intruder = await newUser();
    expect((await call("GET", `/api/orders/${placed.body.order_id}`, intruder)).status).toBe(404);
    const cancel = await call("POST", `/api/orders/${placed.body.order_id}/cancel`, intruder);
    expect([cancel.status, cancel.body.error.code]).toEqual([404, "NOT_FOUND"]);
    expect((await call("GET", "/api/orders/latest", intruder)).status).toBe(404);
    expect((await call("GET", `/api/orders/${placed.body.order_id}`, owner.who)).body.status).toBe("PLACED");
  });

  dbIt("an unsafe dish added directly by id is refused, for fixtures and for real dataset dishes", async () => {
    const peanut = await newUser({ allergens: ["peanuts"] });
    const fixture = await add(peanut, "DTEST01");
    expect([fixture.status, fixture.body.error.code]).toEqual([409, "ALLERGEN_CONFLICT"]);

    const [real] = await state.db
      .select({ id: dishes.id, name: dishes.name })
      .from(dishes)
      .where(and(arrayContains(dishes.allergens, ["peanut"]), not(like(dishes.id, "DTEST%"))))
      .limit(1);
    const r = await add(peanut, real!.id);
    expect([r.status, r.body.error.code]).toEqual([409, "ALLERGEN_CONFLICT"]);
    expect(JSON.stringify(r.body)).not.toContain(real!.name); // codes and ids only, no dish text in the error

    const veg = await newUser({ diet: "veg" });
    const [meat] = await state.db.select({ id: dishes.id }).from(dishes).where(and(eq(dishes.vegType, "nonveg"), not(like(dishes.id, "DTEST%")))).limit(1);
    expect((await add(veg, meat!.id)).body.error.code).toBe("DIET_CONFLICT");

    for (const who of [peanut, veg]) expect((await call("GET", "/api/cart", who)).body.lines).toEqual([]);
  });

  dbIt("set mode and PATCH can't raise the quantity of a dish that became unsafe", async () => {
    const who = await newUser();
    await add(who, "DTEST03");
    await call("PUT", "/api/me/profile", who, { allergens: ["dairy"], address: HOME });
    expect((await call("POST", "/api/cart/items", who, { dish_id: "DTEST03", quantity: 3, mode: "set" })).body.error.code).toBe("ALLERGEN_CONFLICT");
    expect((await call("PATCH", "/api/cart/items/DTEST03", who, { quantity: 2 })).body.error.code).toBe("ALLERGEN_CONFLICT");
    // Removing it is always allowed.
    expect((await call("DELETE", "/api/cart/items/DTEST03", who)).body.lines).toEqual([]);
  });

  dbIt("a user_id smuggled into a body is rejected, never used", async () => {
    const victim = await newUser();
    const attacker = await newUser();
    const r = await call("POST", "/api/cart/items", attacker, { dish_id: "DTEST02", quantity: 1, user_id: victim.userId });
    expect(r.status).toBe(400);
    expect((await call("GET", "/api/cart", victim)).body.lines).toEqual([]);
  });

  dbIt("a closed restaurant's dish can't be added at all", async () => {
    await setRestaurantOpen(state.db, "RTEST2", false);
    const r = await add(await newUser(), "DTEST11");
    expect([r.status, r.body.error.code]).toEqual([409, "RESTAURANT_CLOSED"]);
  });
});
