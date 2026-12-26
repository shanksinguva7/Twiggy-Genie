import { afterAll, beforeAll, describe, expect } from "vitest";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth/tokens";
import { pingDb } from "../src/db/client";
import { CITY_AREAS, CITY_CENTRES, haversineKm, travelMinutes } from "../src/eta";
import { useCommerceDb } from "./helpers/commerce";
import { startServer, type TestServer } from "./helpers/http";

// Thin HTTP wrappers over the commerce services: auth, body validation, status codes and
// the error shape. The rules themselves are tested at the service level.

const { state, dbIt, createUser } = useCommerceDb("COMMERCE ROUTES");
let srv: TestServer | undefined;

beforeAll(async () => {
  if (!state.db) return;
  srv = await startServer(createApp({ checkDb: async () => true, db: state.db, clock: state.clock, simSpeed: 12 }));
});
afterAll(async () => {
  await srv?.close();
});

async function tokenFor(user: Parameters<typeof createUser>[0] = {}) {
  const id = await createUser(user);
  return createAuth({ db: state.db, clock: state.clock }).issueToken(id);
}

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await srv!.fetch(path, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe("commerce routes", () => {
  dbIt("every commerce route needs a bearer token", async () => {
    const routes: [string, string][] = [
      ["GET", "/api/cart"],
      ["POST", "/api/cart/items"],
      ["PATCH", "/api/cart/items/DTEST02"],
      ["DELETE", "/api/cart/items/DTEST02"],
      ["DELETE", "/api/cart"],
      ["POST", "/api/cart/preview"],
      ["POST", "/api/orders"],
      ["GET", "/api/orders/latest"],
      ["GET", "/api/orders/00000000-0000-0000-0000-000000000000"],
      ["POST", "/api/orders/00000000-0000-0000-0000-000000000000/cancel"],
    ];
    for (const [method, path] of routes) {
      const r = await call(method, path, undefined, method === "GET" ? undefined : {});
      expect(r.status, `${method} ${path}`).toBe(401);
      expect(r.body.error.code).toBe("unauthorized");
    }
  });

  dbIt("the whole flow: add, view, update, preview, place (201), track, cancel", async () => {
    const t = await tokenFor();
    expect((await call("GET", "/api/cart", t)).body).toMatchObject({ lines: [], total_paise: 0 });

    const added = await call("POST", "/api/cart/items", t, { dish_id: "DTEST02", quantity: 1, note: "no onion" });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ total_rupees: 300, eta: { minutes: 16, prep: 10, travel: 6 } });
    expect(added.body.lines[0].note).toEqual({ untrusted_text: "no onion" });

    expect((await call("PATCH", "/api/cart/items/DTEST02", t, { quantity: 2 })).body.total_rupees).toBe(600);

    const preview = await call("POST", "/api/cart/preview", t);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ total_rupees: 600, required_acknowledgements: [] });

    const placed = await call("POST", "/api/orders", t, { confirmation_id: preview.body.confirmation_id });
    expect(placed.status).toBe(201);
    expect(placed.body).toMatchObject({ status: "PLACED", total_rupees: 600, cancellable: true });
    expect((await call("GET", "/api/cart", t)).body.lines).toEqual([]);

    const id = placed.body.order_id;
    expect((await call("GET", `/api/orders/${id}`, t)).body).toMatchObject({ order_id: id, status: "PLACED" });
    expect((await call("GET", "/api/orders/latest", t)).body.order_id).toBe(id);

    const cancelled = await call("POST", `/api/orders/${id}/cancel`, t);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({ status: "CANCELLED", already_cancelled: false });
  });

  dbIt("domain errors use the error shape with hint, retryable and details", async () => {
    const t = await tokenFor({ allergens: ["peanut"] });
    const r = await call("POST", "/api/cart/items", t, { dish_id: "DTEST01", quantity: 1 });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({
      code: "ALLERGEN_CONFLICT",
      message: expect.stringContaining("DTEST01"),
      hint: expect.any(String),
      retryable: false,
      violations: [expect.objectContaining({ code: "ALLERGEN", dish_id: "DTEST01" })],
      alternatives: expect.any(Array),
    });
  });

  dbIt("bodies are validated: bad quantity, wrong types, missing fields and unknown keys are 400 invalid_request", async () => {
    const t = await tokenFor();
    const bad: unknown[] = [
      {},
      { dish_id: "DTEST02" },
      { dish_id: "DTEST02", quantity: 0 },
      { dish_id: "DTEST02", quantity: 11 },
      { dish_id: "DTEST02", quantity: "2" },
      { dish_id: "DTEST02", quantity: 1, mode: "replace" },
      { dish_id: "DTEST02", quantity: 1, user_id: "00000000-0000-0000-0000-000000000000" },
      { dish_id: "DTEST02", quantity: 1, note: "x".repeat(201) },
    ];
    for (const body of bad) {
      const r = await call("POST", "/api/cart/items", t, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe("invalid_request");
    }
    expect((await call("POST", "/api/cart/items", t, { dish_id: "DTEST02", quantity: 0, mode: "set" })).status).toBe(200);
    expect((await call("PATCH", "/api/cart/items/DTEST02", t, { quantity: -1 })).status).toBe(400);
    expect((await call("POST", "/api/orders", t, { confirmation_id: 5 })).status).toBe(400);
    expect((await call("POST", "/api/orders", t, { confirmation_id: "x", acknowledgements: "HIGH_VALUE" })).status).toBe(400);
  });

  dbIt("status codes for the main domain errors", async () => {
    const t = await tokenFor();
    expect((await call("POST", "/api/cart/items", t, { dish_id: "D9999", quantity: 1 })).status).toBe(404);
    expect((await call("PATCH", "/api/cart/items/DTEST02", t, { quantity: 2 })).body.error.code).toBe("NOT_FOUND");
    expect((await call("DELETE", "/api/cart/items/DTEST02", t)).status).toBe(404);
    const empty = await call("POST", "/api/cart/preview", t);
    expect([empty.status, empty.body.error.code]).toEqual([409, "CART_EMPTY"]);
    const required = await call("POST", "/api/orders", t, {});
    expect([required.status, required.body.error.code]).toEqual([400, "CONFIRMATION_REQUIRED"]);
    const invalid = await call("POST", "/api/orders", t, { confirmation_id: "cnf_nope" });
    expect([invalid.status, invalid.body.error.code]).toEqual([404, "CONFIRMATION_INVALID"]);
    expect((await call("GET", "/api/orders/latest", t)).status).toBe(404);
    expect((await call("GET", "/api/orders/not-a-uuid", t)).body.error.code).toBe("NOT_FOUND");
  });

  dbIt("DELETE /api/cart clears the cart", async () => {
    const t = await tokenFor();
    await call("POST", "/api/cart/items", t, { dish_id: "DTEST02", quantity: 3 });
    const r = await call("DELETE", "/api/cart", t);
    expect([r.status, r.body.lines, r.body.total_paise]).toEqual([200, [], 0]);
  });
});

describe("ETA from the delivery address", () => {
  // RTEST1 sits at 12.97194, 77.595915 in Bengaluru (test/helpers/commerce.ts).
  const RTEST1 = { lat: 12.97194, lng: 77.595915 };

  dbIt("search, menu and cart time delivery to the address's area; without one, to the city centre", async () => {
    const centre = await tokenFor();
    const area = await tokenFor({ addressLine: "1 Test Road", addressArea: "Malleshwaram" });
    const travelTo = (point: { lat: number; lng: number }) => travelMinutes(haversineKm(RTEST1, point));

    const menu = async (t: string) => (await call("GET", "/api/restaurants/RTEST1/menu", t)).body;
    const [m0, m1] = [await menu(centre), await menu(area)];
    const lemon = (m: any) => m.dishes.find((d: any) => d.id === "DTEST02").eta;
    expect(lemon(m0)).toEqual({ minutes: 10 + travelTo(CITY_CENTRES.Bengaluru), prep: 10, travel: travelTo(CITY_CENTRES.Bengaluru) });
    expect(lemon(m1)).toEqual({ minutes: 10 + travelTo(CITY_AREAS.Bengaluru.Malleshwaram), prep: 10, travel: travelTo(CITY_AREAS.Bengaluru.Malleshwaram) });
    expect(lemon(m1).travel).not.toBe(lemon(m0).travel);

    const searched = (await call("GET", "/api/search?q=lemon%20rice", area)).body.restaurants.find((r: any) => r.id === "RTEST1");
    expect(searched.dishes.find((d: any) => d.id === "DTEST02").eta).toEqual(lemon(m1));

    await call("POST", "/api/cart/items", area, { dish_id: "DTEST02", quantity: 1 });
    expect((await call("GET", "/api/cart", area)).body.eta).toEqual(lemon(m1));
    expect((await call("POST", "/api/cart/preview", area)).body.eta).toEqual(lemon(m1));
  });
});
