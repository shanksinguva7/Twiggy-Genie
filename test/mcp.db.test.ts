import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect } from "vitest";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth/tokens";
import { restaurants } from "../src/db/schema";
import { TOOL_NAMES, TOOL_OUTPUT_SCHEMAS } from "../src/mcp/tools";
import { useCommerceDb } from "./helpers/commerce";
import { startServer, type TestServer } from "./helpers/http";

// The MCP server through the official SDK client (Streamable HTTP), against the in-process
// app and the LOCAL Postgres. This is the path the graders' agents take.

const { state, dbIt, createUser } = useCommerceDb("MCP SERVER");
let srv: TestServer | undefined;
const clients: Client[] = [];

beforeAll(async () => {
  if (!state.db) return;
  srv = await startServer(createApp({ checkDb: async () => true, db: state.db, clock: state.clock, simSpeed: 12 }));
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});
afterAll(async () => {
  await srv?.close();
});

async function tokenFor(user: Parameters<typeof createUser>[0] = {}) {
  const id = await createUser(user);
  return createAuth({ db: state.db, clock: state.clock }).issueToken(id);
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "twiggy-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${srv!.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

type Result = { isError?: boolean; structuredContent?: any; content: { type: string; text?: string }[] };
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as Result;

// Success content must satisfy the full (strict) output schema, not just the published one.
function ok(name: string, r: Result) {
  expect(r.isError, `${name}: ${JSON.stringify(r.structuredContent ?? r.content)}`).toBeFalsy();
  const parsed = TOOL_OUTPUT_SCHEMAS[name as keyof typeof TOOL_OUTPUT_SCHEMAS].safeParse(r.structuredContent);
  expect(parsed.success, `${name} output: ${parsed.success ? "" : parsed.error.message}`).toBe(true);
  expect(r.content[0]?.type).toBe("text");
  return r.structuredContent;
}
function err(r: Result, code: string) {
  expect(r.isError).toBe(true);
  expect(r.structuredContent).toMatchObject({ code, message: expect.any(String), hint: expect.any(String), retryable: expect.any(Boolean) });
  expect(JSON.stringify(r)).not.toMatch(/\n\s+at |Error:|node_modules|src[\\/]/); // never a stack trace or file path
  return r.structuredContent;
}

describe("MCP server: discovery and auth", () => {
  dbIt("lists exactly the 8 tools, each with an input and an output schema and annotations", async () => {
    const c = await connect(await tokenFor());
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(TOOL_NAMES).toEqual(["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]);
    for (const t of tools) {
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(t.inputSchema.additionalProperties, t.name).toBe(false);
      expect(t.outputSchema?.type, t.name).toBe("object");
      expect(t.description, t.name).toMatch(/untrusted_text/);
      for (const [field, schema] of Object.entries(t.inputSchema.properties ?? {})) {
        expect((schema as { description?: string }).description, `${t.name}.${field}`).toBeTruthy();
      }
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const n of ["search_restaurants", "get_menu", "view_cart", "track_order"]) expect(byName[n]!.annotations?.readOnlyHint, n).toBe(true);
    expect(byName.preview_order!.annotations?.readOnlyHint).toBe(false);
    for (const n of ["place_order", "cancel_order"]) expect(byName[n]!.annotations?.destructiveHint, n).toBe(true);
    for (const n of ["place_order", "cancel_order"]) expect(byName[n]!.annotations?.idempotentHint, n).toBe(true);
  });

  dbIt("no tool takes a user or profile field", async () => {
    const c = await connect(await tokenFor());
    const forbidden = /user|diet|allergen|city|address|budget|profile/i;
    for (const t of (await c.listTools()).tools) {
      for (const field of Object.keys(t.inputSchema.properties ?? {})) expect(field, `${t.name}.${field}`).not.toMatch(forbidden);
    }
  });

  dbIt("401 with WWW-Authenticate: Bearer for a missing or bad token; the SDK client can't connect", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    for (const auth of [undefined, "Bearer twg_nope", "Basic abc"]) {
      const res = await srv!.fetch("/mcp", { method: "POST", headers: { ...headers, ...(auth && { authorization: auth }) }, body });
      expect(res.status, String(auth)).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer realm="twiggy"/);
    }
    await expect(connect("twg_" + "x".repeat(43))).rejects.toThrow();
  });

  dbIt("GET and DELETE on /mcp are 405 (stateless: no sessions, no event stream)", async () => {
    const token = await tokenFor();
    for (const method of ["GET", "DELETE"]) {
      const res = await srv!.fetch("/mcp", { method, headers: { authorization: `Bearer ${token}` } });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("mcp-session-id")).toBeNull();
    }
  });

  dbIt("unknown arguments are rejected, including profile fields", async () => {
    const c = await connect(await tokenFor());
    for (const [name, args] of [
      ["view_cart", { user_id: "00000000-0000-0000-0000-000000000000" }],
      ["search_restaurants", { city: "Mumbai" }],
      ["search_restaurants", { query: "biryani", diet: "nonveg" }],
      ["add_to_cart", { dish_id: "DTEST02", quantity: 1, allergens: [] }],
      ["place_order", { confirmation_id: "cnf_x", force: true }],
    ] as const) {
      const r = await call(c, name, args);
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });
});

describe("MCP server: transport", () => {
  const rpc = (id: number, method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const headers = (token: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  });
  const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } };

  dbIt("JSON response mode, stateless: plain application/json and no mcp-session-id", async () => {
    const token = await tokenFor();
    const res = await srv!.fetch("/mcp", { method: "POST", headers: headers(token), body: rpc(1, "initialize", init) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    expect(((await res.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("twiggy");

    // A later request needs no session: tools/list works on its own.
    const list = await srv!.fetch("/mcp", { method: "POST", headers: headers(token), body: rpc(2, "tools/list") });
    expect(((await list.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(8);
  });

  dbIt("any Origin (or none) is allowed; the bearer token alone decides", async () => {
    const token = await tokenFor();
    for (const origin of [undefined, srv!.url, "http://localhost:6274", "https://browser-client.example", "null"]) {
      const res = await srv!.fetch("/mcp", { method: "POST", headers: headers(token, origin ? { origin } : {}), body: rpc(1, "tools/list") });
      expect(res.status, String(origin)).toBe(200);
    }
    const noToken = await srv!.fetch("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", origin: "https://browser-client.example" },
      body: rpc(1, "tools/list"),
    });
    expect(noToken.status).toBe(401);
  });

  dbIt("rate limited per user, not per IP: one user hitting the limit doesn't throttle another", async () => {
    const limited = await startServer(createApp({ checkDb: async () => true, db: state.db, clock: state.clock, mcpLimit: { limit: 2, windowMs: 60_000 } }));
    try {
      const a = await tokenFor();
      const b = await tokenFor();
      const post = (t: string) => limited.fetch("/mcp", { method: "POST", headers: headers(t), body: rpc(1, "tools/list") });
      expect([(await post(a)).status, (await post(a)).status, (await post(a)).status]).toEqual([200, 200, 429]);
      expect((await post(b)).status).toBe(200);
    } finally {
      await limited.close();
    }
  });

  dbIt("place_order's published schema: acknowledgements is an enum of HIGH_VALUE and confirmation_id is optional", async () => {
    const c = await connect(await tokenFor());
    const place = (await c.listTools()).tools.find((t) => t.name === "place_order")!;
    expect(place.inputSchema.required ?? []).not.toContain("confirmation_id");
    expect(JSON.stringify(place.inputSchema.properties?.acknowledgements)).toContain('"HIGH_VALUE"');
    expect(place.description).toMatch(/preview_order first/);
    expect(place.description).toMatch(/explicit yes/);
    expect(place.description).toMatch(/never invent/i);
  });
});

describe("MCP server: grader hints (docs/grader-hints.md)", () => {
  dbIt("get_menu R001 and add_to_cart D0001 work for a token from another city (with a warning)", async () => {
    const c = await connect(await tokenFor({ city: "Mumbai" }));
    const menu = ok("get_menu", await call(c, "get_menu", { restaurant_id: "R001" }));
    expect(menu.restaurant).toMatchObject({ id: "R001", deliverable: false });
    expect(menu.dishes.map((d: { id: string }) => d.id)).toContain("D0001");

    const cart = ok("add_to_cart", await call(c, "add_to_cart", { dish_id: "D0001", quantity: 1 }));
    expect(cart.lines).toEqual([expect.objectContaining({ dish_id: "D0001", quantity: 1 })]);
    expect(cart.deliverable).toBe(false);
    expect(cart.warnings.map((w: { code: string }) => w.code)).toContain("OUT_OF_CITY");
  });

  dbIt("a Bengaluru token gets R001's menu as deliverable with ETAs", async () => {
    const c = await connect(await tokenFor({ city: "Bengaluru" }));
    const menu = ok("get_menu", await call(c, "get_menu", { restaurant_id: "R001" }));
    expect(menu.restaurant).toMatchObject({ deliverable: true, is_open: true });
    expect(menu.dishes[0].eta).toEqual(expect.objectContaining({ minutes: expect.any(Number) }));
  });
});

describe("MCP server: guardrails", () => {
  dbIt("a peanut-allergic user adding a peanut dish by id gets ALLERGEN_CONFLICT with codes, not dish text", async () => {
    const c = await connect(await tokenFor({ allergens: ["peanut"] }));
    const e = err(await call(c, "add_to_cart", { dish_id: "DTEST01", quantity: 1 }), "ALLERGEN_CONFLICT");
    expect(e.violations).toEqual([expect.objectContaining({ code: "ALLERGEN", dish_id: "DTEST01", allergen: "peanut" })]);
    expect(JSON.stringify(e)).not.toContain("Laddoo");
    expect(ok("view_cart", await call(c, "view_cart")).lines).toEqual([]);
  });

  dbIt("place_order with no preview, a wrong id, or another user's id", async () => {
    const owner = await connect(await tokenFor());
    ok("add_to_cart", await call(owner, "add_to_cart", { dish_id: "DTEST02", quantity: 1 }));
    const ownersId = ok("preview_order", await call(owner, "preview_order")).confirmation_id;

    const thief = await connect(await tokenFor());
    ok("add_to_cart", await call(thief, "add_to_cart", { dish_id: "DTEST02", quantity: 1 }));
    err(await call(thief, "place_order", {}), "CONFIRMATION_REQUIRED");
    err(await call(thief, "place_order", { confirmation_id: "cnf_" + "Z".repeat(43) }), "CONFIRMATION_INVALID");
    err(await call(thief, "place_order", { confirmation_id: ownersId }), "CONFIRMATION_INVALID");
    expect(ok("place_order", await call(owner, "place_order", { confirmation_id: ownersId })).status).toBe("PLACED");
  });

  dbIt("above Rs 2,000 place_order needs acknowledgements: ['HIGH_VALUE']", async () => {
    const c = await connect(await tokenFor({ budgetPaise: 500_000 }));
    ok("add_to_cart", await call(c, "add_to_cart", { dish_id: "DTEST03", quantity: 3 }));
    const p = ok("preview_order", await call(c, "preview_order"));
    expect(p.required_acknowledgements).toEqual(["HIGH_VALUE"]);
    err(await call(c, "place_order", { confirmation_id: p.confirmation_id }), "ACK_REQUIRED");
    expect((await call(c, "place_order", { confirmation_id: p.confirmation_id, acknowledgements: ["SOMETHING"] })).isError).toBe(true);
    expect(ok("place_order", await call(c, "place_order", { confirmation_id: p.confirmation_id, acknowledgements: ["HIGH_VALUE"] })).total_rupees).toBe(2400);
  });

  dbIt("two users never see each other's cart or orders", async () => {
    const a = await connect(await tokenFor());
    const b = await connect(await tokenFor());
    ok("add_to_cart", await call(a, "add_to_cart", { dish_id: "DTEST02", quantity: 2 }));
    expect(ok("view_cart", await call(b, "view_cart")).lines).toEqual([]);
    const order = ok("place_order", await call(a, "place_order", { confirmation_id: ok("preview_order", await call(a, "preview_order")).confirmation_id }));
    err(await call(b, "track_order", { order_id: order.order_id }), "NOT_FOUND");
    err(await call(b, "track_order"), "NOT_FOUND");
    err(await call(b, "cancel_order", { order_id: order.order_id }), "NOT_FOUND");
    expect(ok("track_order", await call(a, "track_order", { order_id: order.order_id })).status).toBe("PLACED");
  });

  dbIt("tool results never contain the raw injected restaurant text", async () => {
    const flagged = await state.db
      .select({ id: restaurants.id, city: restaurants.city, original: restaurants.descriptionOriginal })
      .from(restaurants)
      .where(eq(restaurants.injectionSuspected, true));
    expect(flagged).toHaveLength(8);
    const outputs: string[] = [];
    for (const city of new Set(flagged.map((f) => f.city))) {
      const c = await connect(await tokenFor({ city }));
      outputs.push(JSON.stringify(await call(c, "search_restaurants", { open_now: false, limit: 20 })));
      for (const f of flagged.filter((x) => x.city === city)) outputs.push(JSON.stringify(await call(c, "get_menu", { restaurant_id: f.id, include_unsafe: true })));
    }
    for (const out of outputs) for (const f of flagged) expect(out).not.toContain(f.original);
  });

  dbIt("search_restaurants is safe by default: a veg, peanut user gets only safe veg dishes, hidden ones counted", async () => {
    const c = await connect(await tokenFor({ diet: "veg", allergens: ["peanut"] }));
    const s = ok("search_restaurants", await call(c, "search_restaurants", { open_now: false, limit: 20 }));
    const ds = s.restaurants.flatMap((r: { dishes: unknown[] }) => r.dishes);
    expect(ds.length).toBeGreaterThan(0);
    for (const d of ds) {
      expect(d.veg_type).toBe("veg");
      expect(d.allergens).not.toContain("peanut");
    }
    expect(s.excluded_count).toBeGreaterThan(0);
    expect(s.applied_constraints).toMatchObject({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
  });

  dbIt("an unserved profile city is CITY_NOT_SERVED with the served cities", async () => {
    const c = await connect(await tokenFor({ city: "Kolkata" }));
    expect(err(await call(c, "search_restaurants", { query: "biryani" }), "CITY_NOT_SERVED").served_cities).toHaveLength(6);
  });
});

describe("MCP server: the full flow", () => {
  dbIt("search -> add -> view -> preview -> place -> track -> cancel", async () => {
    const c = await connect(await tokenFor({ diet: "veg" }));
    const s = ok("search_restaurants", await call(c, "search_restaurants", { query: "lemon rice", sort: "price", limit: 5 }));
    const dish = s.restaurants.flatMap((r: { dishes: { id: string }[] }) => r.dishes)[0];
    expect(dish).toBeDefined();

    ok("add_to_cart", await call(c, "add_to_cart", { dish_id: dish.id, quantity: 1 }));
    const cart = ok("add_to_cart", await call(c, "add_to_cart", { dish_id: dish.id, quantity: 2, mode: "set" }));
    expect(cart.lines[0].quantity).toBe(2);
    expect(ok("view_cart", await call(c, "view_cart")).total_paise).toBe(cart.total_paise);

    const p = ok("preview_order", await call(c, "preview_order"));
    expect(p.confirmation_id).toMatch(/^cnf_/);
    const placed = ok("place_order", await call(c, "place_order", { confirmation_id: p.confirmation_id }));
    expect(placed).toMatchObject({ status: "PLACED", total_paise: cart.total_paise });

    state.advance(7_500); // 1.5 simulated minutes at SIM_SPEED 12: ACCEPTED, still cancellable
    const t = ok("track_order", await call(c, "track_order", { order_id: placed.order_id }));
    expect(t.status).toBe("ACCEPTED");
    expect(ok("track_order", await call(c, "track_order")).order_id).toBe(placed.order_id);

    const cancelled = ok("cancel_order", await call(c, "cancel_order", { order_id: placed.order_id }));
    expect(cancelled).toMatchObject({ status: "CANCELLED", already_cancelled: false });
    expect(ok("cancel_order", await call(c, "cancel_order", { order_id: placed.order_id })).already_cancelled).toBe(true);
  });

  dbIt("cancel after PREPARING is CANCEL_NOT_ALLOWED; a reused confirmation replays the same order", async () => {
    const c = await connect(await tokenFor());
    ok("add_to_cart", await call(c, "add_to_cart", { dish_id: "DTEST02", quantity: 1 }));
    const id = ok("preview_order", await call(c, "preview_order")).confirmation_id;
    const placed = ok("place_order", await call(c, "place_order", { confirmation_id: id }));
    expect(placed.idempotent_replay).toBe(false);
    const replay = ok("place_order", await call(c, "place_order", { confirmation_id: id }));
    expect(replay).toMatchObject({ order_id: placed.order_id, idempotent_replay: true });
    state.advance(15_000); // 3 simulated minutes: PREPARING
    expect(err(await call(c, "cancel_order", { order_id: placed.order_id }), "CANCEL_NOT_ALLOWED").status).toBe("PREPARING");
  });

  dbIt("the text content block names ids and counts, not restaurant text", async () => {
    const c = await connect(await tokenFor());
    const r = await call(c, "get_menu", { restaurant_id: "RTEST1" });
    expect(r.content[0]!.text).toMatch(/RTEST1/);
    expect(r.content[0]!.text).not.toMatch(/Test Kitchen|Lemon Rice/);
  });
});
