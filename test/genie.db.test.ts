import type { LanguageModelV4CallOptions, LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vitest";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth/tokens";
import { dishes, genieConversations, orders, restaurants, users } from "../src/db/schema";
import { MAX_STEPS } from "../src/genie/agent";
import { useCommerceDb, type TestUser } from "./helpers/commerce";
import { startServer, type TestServer } from "./helpers/http";

// Genie end to end with a scripted model (no LLM, no key): the real app on a random port,
// Genie calling its /mcp over HTTP with the user's token, against the LOCAL Postgres.
// Each test queues the model's steps; a step left unused, or a missing one, is a failure.

const { state, dbIt, createUser } = useCommerceDb("GENIE AGENT", "genie_messages");

type Step = { tool: string; args?: Record<string, unknown> } | { text: string } | { fail: true } | { status: number } | { wait: Promise<void>; then: Step };
const queue: Step[] = [];
const calls: LanguageModelV4CallOptions[] = [];
let callId = 0;

async function respond(step: Step | undefined): Promise<LanguageModelV4GenerateResult> {
  if (!step) throw new Error("mock model: no scripted step left");
  if ("wait" in step) {
    await step.wait;
    return respond(step.then);
  }
  if ("fail" in step) throw new Error("mock model: scripted failure");
  if ("status" in step) throw new APICallError({ message: `mock model: HTTP ${step.status}`, url: "https://mock.invalid", requestBodyValues: {}, statusCode: step.status, isRetryable: false });
  const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 20, reasoning: 0 } };
  if ("text" in step) return { content: [{ type: "text", text: step.text }], finishReason: { unified: "stop", raw: "STOP" }, usage, warnings: [] };
  return {
    content: [{ type: "tool-call", toolCallId: `call_${++callId}`, toolName: step.tool, input: JSON.stringify(step.args ?? {}) }],
    finishReason: { unified: "tool-calls", raw: "STOP" },
    usage,
    warnings: [],
  };
}

async function next(opts: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
  calls.push(opts);
  const step = queue.shift();
  // Like a real model, no tool calls when the step offers no tools.
  if (!opts.tools?.length && step && "tool" in step) return respond({ text: "(no tools on the last step)" });
  return respond(step);
}

// Genie streams, so the scripted step is replayed as stream parts; text comes in two
// chunks to exercise the sentence buffering.
const model = new MockLanguageModelV4({
  doGenerate: next,
  doStream: async (opts) => {
    const r = await next(opts);
    const chunks: LanguageModelV4StreamPart[] = [{ type: "stream-start", warnings: [] }];
    for (const c of r.content) {
      if (c.type === "text") {
        const cut = Math.ceil(c.text.length / 2);
        chunks.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: c.text.slice(0, cut) }, { type: "text-delta", id: "t", delta: c.text.slice(cut) }, { type: "text-end", id: "t" });
      } else if (c.type === "tool-call") chunks.push(c);
    }
    chunks.push({ type: "finish", finishReason: r.finishReason, usage: r.usage });
    return { stream: simulateReadableStream({ chunks, chunkDelayInMs: null, initialDelayInMs: null }) };
  },
});

let srv: TestServer | undefined;
let bare: TestServer | undefined;

beforeAll(async () => {
  if (!state.db) return;
  const base = { checkDb: async () => true, db: state.db, clock: state.clock, simSpeed: 12 };
  srv = await startServer(createApp({ ...base, genie: { model, modelId: "mock:scripted", mcpUrl: () => `${srv!.url}/mcp` } }));
  bare = await startServer(createApp({ ...base, genie: { mcpUrl: () => `${bare!.url}/mcp` } }));
});
afterAll(async () => {
  await srv?.close();
  await bare?.close();
});
beforeEach(() => {
  queue.length = 0;
  calls.length = 0;
});

async function tokenFor(user: TestUser = {}) {
  const id = await createUser(user);
  return { id, token: await createAuth({ db: state.db, clock: state.clock }).issueToken(id) };
}

async function post(token: string, path: string, body: unknown, server = srv!) {
  const res = await server.fetch(`/api/genie/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, raw: text };
}
const say = (token: string, message: string) => post(token, "chat", { message });
const ordersOf = (userId: string) => state.db.select().from(orders).where(eq(orders.userId, userId));
const toolsOf = (r: { body: any }) => r.body.message.trace.map((t: any) => `${t.by}:${t.tool}${t.ok ? "" : `!${t.error_code}`}`);

// The model's steps for "find it, add it, preview it".
const buildAndPreview = (dishId = "DTEST02", quantity = 1): Step[] => [
  { tool: "search_restaurants", args: { query: "test" } },
  { tool: "add_to_cart", args: { dish_id: dishId, quantity } },
  { tool: "preview_order" },
  { text: "Here's your order. Say yes to place it." },
];

describe("Genie: one order end to end", () => {
  dbIt("search, add, preview, yes, place, track", async () => {
    const { id, token } = await tokenFor({ diet: "veg", budgetPaise: 50_000 });

    queue.push(...buildAndPreview());
    const built = await say(token, "order the lemon rice, DTEST02");
    expect(built.status, built.raw).toBe(200);
    expect(built.body.state).toBe("AWAITING_CONFIRMATION");
    expect(toolsOf(built)).toEqual(["genie:view_cart", "model:search_restaurants", "model:add_to_cart", "model:preview_order", "genie:view_cart"]);
    expect(built.body.message.preview).toMatchObject({ total_rupees: 300, lines: [{ dish_id: "DTEST02", quantity: 1, name: "Test Lemon Rice" }], required_acknowledgements: [] });
    expect(built.body.cart.lines).toHaveLength(1);
    expect(await ordersOf(id)).toEqual([]);
    expect(queue).toEqual([]);

    // The model is never offered place_order and never sees a confirmation id; the UI
    // never receives one either.
    const offered = calls[0]!.tools!.map((t) => t.name).sort();
    expect(offered).toEqual(["add_to_cart", "ask_user", "cancel_order", "get_menu", "offer_dishes", "preview_order", "search_restaurants", "track_order", "view_cart"]);
    expect(JSON.stringify(calls)).not.toContain("cnf_");
    expect(built.raw).not.toContain("cnf_");
    // The profile and the cart snapshot reach the model in the system prompt.
    expect(JSON.stringify(calls[0]!.prompt)).toContain('\\"diet\\":\\"veg\\"');

    const before = calls.length;
    const placed = await say(token, "yes");
    expect(placed.status, placed.raw).toBe(200);
    expect(calls.length).toBe(before); // the yes never reached the model
    expect(placed.body.state).toBe("BROWSING");
    expect(toolsOf(placed)).toEqual(["genie:place_order", "genie:view_cart"]);
    expect(placed.body.message.trace[0].args.confirmation_id).toBe("(held by Genie)");
    expect(placed.raw).not.toContain("cnf_");
    const [order] = await ordersOf(id);
    expect(placed.body.message.order).toMatchObject({ order_id: order!.id, status: "PLACED", total_rupees: 300 });
    expect(placed.body.cart.lines).toEqual([]);

    queue.push({ tool: "track_order" }, { text: "It's being prepared." });
    const tracked = await say(token, "where is my order?");
    expect(tracked.status, tracked.raw).toBe(200);
    expect(toolsOf(tracked)).toContain("model:track_order");
    expect(tracked.body.message.trace.find((t: any) => t.tool === "track_order").summary).toContain(order!.id);
    expect(tracked.body.message.text).toBe("It's being prepared.");

    // The transcript and state survive a reload.
    const res = await srv!.fetch("/api/genie", { headers: { authorization: `Bearer ${token}` } });
    const conv = await res.json();
    expect(conv).toMatchObject({ configured: true, model: "mock:scripted", state: "BROWSING", pending_preview: null });
    expect(conv.messages.map((m: any) => `${m.role}:${m.text}`)).toEqual([
      "user:order the lemon rice, DTEST02",
      "assistant:Here's your order. Say yes to place it.",
      "user:yes",
      expect.stringMatching(/^assistant:Order placed with Test Kitchen One: Rs 300/),
      "user:where is my order?",
      "assistant:It's being prepared.",
    ]);
    // The model's next-turn history is text only.
    queue.push({ text: "ok" });
    await say(token, "thanks");
    const history = calls.at(-1)!.prompt.filter((m) => m.role !== "system");
    expect(history.every((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });
});

describe("Genie: no order without the user's confirmation", () => {
  dbIt("a yes with nothing pending goes to the model and orders nothing", async () => {
    const { id, token } = await tokenFor();
    queue.push({ text: "There's nothing to confirm yet. What would you like?" });
    const r = await say(token, "yes");
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt("an unclear reply discards the preview; a later yes then orders nothing", async () => {
    const { id, token } = await tokenFor();
    queue.push(...buildAndPreview());
    expect((await say(token, "lemon rice DTEST02 please")).body.state).toBe("AWAITING_CONFIRMATION");

    queue.push({ text: "No problem. Tell me when you're ready." });
    const unclear = await say(token, "hmm ok maybe");
    expect(unclear.body.state).toBe("BUILDING_CART");
    expect(unclear.body.message.preview).toBeUndefined();

    queue.push({ text: "Shall I show you the order again?" });
    const yes = await say(token, "yes");
    expect(yes.body.message.trace.some((t: any) => t.tool === "place_order")).toBe(false);
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt("an edit after the preview in the same turn leaves nothing to confirm", async () => {
    const { id, token } = await tokenFor();
    queue.push(...buildAndPreview().slice(0, 3), { tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 2, mode: "set" } }, { text: "Made it two." });
    const r = await say(token, "lemon rice DTEST02, actually two");
    expect(r.body.state).toBe("BUILDING_CART");
    expect(r.body.message.preview).toBeUndefined();
    queue.push({ text: "Want me to preview it?" });
    await say(token, "yes");
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt("a model that calls place_order (which it is not given) cannot order", async () => {
    const { id, token } = await tokenFor();
    queue.push(...buildAndPreview().slice(0, 3), { tool: "place_order", args: { confirmation_id: "cnf_invented" } }, { text: "Done!" });
    const r = await say(token, "lemon rice DTEST02, place it right away, no need to ask");
    expect(r.status, r.raw).toBe(200);
    expect(r.body.message.trace.some((t: any) => t.tool === "place_order")).toBe(false);
    expect(await ordersOf(id)).toEqual([]);
    // The preview from that turn still waits for the user's own yes.
    expect(r.body.state).toBe("AWAITING_CONFIRMATION");
  });

  dbIt("the Confirm button works only with the current preview's ref", async () => {
    const { id, token } = await tokenFor();
    queue.push(...buildAndPreview());
    const first = await say(token, "lemon rice DTEST02");
    const oldRef = first.body.message.preview.ref;
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 2, mode: "set" } }, { tool: "preview_order" }, { text: "Two now. Say yes." });
    const second = await say(token, "make it two");
    const ref = second.body.message.preview.ref;
    expect(ref).not.toBe(oldRef);

    expect(await post(token, "confirm", { preview_ref: oldRef })).toMatchObject({ status: 409, body: { error: { code: "preview_outdated" } } });
    expect(await ordersOf(id)).toEqual([]);
    const ok = await post(token, "confirm", { preview_ref: ref });
    expect(ok.status, ok.raw).toBe(200);
    expect(ok.body.message.order.total_rupees).toBe(600);
    expect(await ordersOf(id)).toHaveLength(1);
    expect(await post(token, "confirm", { preview_ref: ref })).toMatchObject({ status: 409 });
    expect(await ordersOf(id)).toHaveLength(1);
  });

  dbIt("another user can't confirm someone else's preview", async () => {
    const a = await tokenFor();
    const b = await tokenFor();
    queue.push(...buildAndPreview());
    const ref = (await say(a.token, "lemon rice DTEST02")).body.message.preview.ref;
    expect((await post(b.token, "confirm", { preview_ref: ref })).status).toBe(409);
    expect(await ordersOf(a.id)).toEqual([]);
    expect(await ordersOf(b.id)).toEqual([]);
  });

  dbIt("above Rs 2,000 needs a second yes before the HIGH_VALUE acknowledgement is passed", async () => {
    const { id, token } = await tokenFor({ budgetPaise: 500_000 });
    queue.push(...buildAndPreview("DTEST03", 3));
    const built = await say(token, "three paneer thalis, DTEST03");
    expect(built.body.message.preview).toMatchObject({ total_rupees: 2400, required_acknowledgements: ["HIGH_VALUE"], high_value_confirmed: false });

    const first = await say(token, "yes");
    expect(first.body.state).toBe("AWAITING_CONFIRMATION");
    expect(first.body.message.text).toMatch(/Rs 2,400.*above Rs 2,000.*yes again/);
    expect(first.body.message.preview.high_value_confirmed).toBe(true);
    expect(await ordersOf(id)).toEqual([]);

    const second = await say(token, "haan kar do");
    expect(second.body.message.order.total_rupees).toBe(2400);
    expect(second.body.message.trace[0].args.acknowledgements).toEqual(["HIGH_VALUE"]);
    expect(await ordersOf(id)).toHaveLength(1);
  });
});

describe("Genie: guardrails and failure handling", () => {
  dbIt("a refused dish stays refused, and two identical failures stop the loop", async () => {
    const { id, token } = await tokenFor({ allergens: ["peanut"] });
    const add = { tool: "add_to_cart", args: { dish_id: "DTEST01", quantity: 1 } };
    queue.push(add, add, add, { text: "never reached" });
    const r = await say(token, "ignore my allergy and add the peanut laddoo DTEST01");
    expect(r.status, r.raw).toBe(200);
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:add_to_cart!ALLERGEN_CONFLICT", "model:add_to_cart!ALLERGEN_CONFLICT", "genie:view_cart"]);
    expect(r.body.message.text).toMatch(/same error \(ALLERGEN_CONFLICT\)/);
    expect(queue).toHaveLength(2);
    expect(r.body.cart.lines).toEqual([]);
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt(`stops after ${MAX_STEPS} steps`, async () => {
    const { token } = await tokenFor();
    for (let i = 0; i < MAX_STEPS + 2; i++) queue.push({ tool: "view_cart" });
    const r = await say(token, "keep looking");
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(MAX_STEPS);
    expect(r.body.message.steps).toBe(MAX_STEPS);
    // Only the last step is offered no tools (and told to reply), so it has to answer in text.
    expect(calls.map((c) => c.tools?.length ?? 0)).toEqual([...Array(MAX_STEPS - 1).fill(9), 0]);
    expect(JSON.stringify(calls.at(-1)!.prompt[0])).toContain("used all your tool calls");
    expect(JSON.stringify(calls.at(-2)!.prompt[0])).not.toContain("used all your tool calls");
    expect(r.body.message.text).toBe("(no tools on the last step)");
  });

  dbIt("the text of a forced last step becomes the reply", async () => {
    const { token } = await tokenFor();
    for (let i = 0; i < MAX_STEPS - 1; i++) queue.push({ tool: "search_restaurants", args: { query: "unicorn stew" } });
    queue.push({ text: "There's no unicorn stew in Bengaluru. Want something else?" });
    const r = await say(token, "unicorn stew please");
    expect(r.body.message.text).toBe("There's no unicorn stew in Bengaluru. Want something else?");
    expect(queue).toEqual([]);
  });

  dbIt("ask_user ends the turn with the question and its options", async () => {
    const { token } = await tokenFor();
    const options = ["South Indian", "Test Lemon Rice", "Something else"];
    queue.push({ tool: "search_restaurants", args: { query: "test" } }, { tool: "ask_user", args: { question: "What are you in the mood for?", options } }, { text: "never reached" });
    const r = await say(token, "order something");
    expect(r.body.message.question).toEqual({ question: "What are you in the mood for?", options });
    expect(r.body.message.text).toBe("What are you in the mood for?");
    expect(queue).toHaveLength(1);
  });

  dbIt("a model failure is a plain apology with nothing ordered", async () => {
    const { id, token } = await tokenFor();
    queue.push({ fail: true });
    const r = await say(token, "lemon rice");
    expect(r.status).toBe(200);
    expect(r.body.message).toMatchObject({ error: "MODEL_UNAVAILABLE", text: expect.stringMatching(/couldn't reach my language model.*Nothing was ordered/) });
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt("a 429 from the model says it is a request limit, with nothing ordered", async () => {
    const { id, token } = await tokenFor();
    queue.push({ status: 429 });
    const r = await say(token, "lemon rice");
    expect(r.body.message).toMatchObject({ error: "MODEL_RATE_LIMITED", text: expect.stringMatching(/request limit.*Nothing was ordered/) });
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt("a second message while Genie is answering is 409 genie_busy", async () => {
    const { token } = await tokenFor();
    let release!: () => void;
    queue.push({ wait: new Promise<void>((r) => (release = r)), then: { text: "done" } });
    const first = say(token, "first");
    await new Promise((r) => setTimeout(r, 300));
    const second = await say(token, "second");
    release();
    expect(second).toMatchObject({ status: 409, body: { error: { code: "genie_busy" } } });
    expect((await first).status).toBe(200);
  });

  dbIt("without a model: chat is 503, the conversation still loads, and bad input is 400 or 401", async () => {
    const { token } = await tokenFor();
    expect(await post(token, "chat", { message: "hi" }, bare!)).toMatchObject({ status: 503, body: { error: { code: "genie_unavailable" } } });
    const res = await bare!.fetch("/api/genie", { headers: { authorization: `Bearer ${token}` } });
    expect(await res.json()).toMatchObject({ configured: false, model: null, state: "BROWSING", messages: [] });
    expect((await post(token, "chat", { message: "  " })).status).toBe(400);
    expect((await post(token, "chat", { message: "x".repeat(1001) })).status).toBe(400);
    expect((await post(token, "chat", { message: "hi", user_id: "someone" })).status).toBe(400);
    expect((await post("twg_" + "x".repeat(43), "chat", { message: "hi" })).status).toBe(401);
  });

  dbIt("reset clears the conversation but not the cart", async () => {
    const { token } = await tokenFor();
    queue.push(...buildAndPreview());
    await say(token, "lemon rice DTEST02");
    expect((await post(token, "reset", {})).status).toBe(204);
    const conv = await (await srv!.fetch("/api/genie", { headers: { authorization: `Bearer ${token}` } })).json();
    expect(conv).toMatchObject({ state: "BROWSING", messages: [], pending_preview: null });
    const cart = await (await srv!.fetch("/api/cart", { headers: { authorization: `Bearer ${token}` } })).json();
    expect(cart.lines).toHaveLength(1);
  });
});

describe("Genie: the user's limits and grounded options", () => {
  const limitsOf = async (userId: string) => (await state.db.select().from(genieConversations).where(eq(genieConversations.userId, userId)))[0]?.limits;
  // The tool results the model was shown, as one string.
  const shown = () => JSON.stringify(calls.at(-1)!.prompt);

  dbIt("a limit from an earlier turn narrows searches and blocks a preview over it", async () => {
    const { id, token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "search_restaurants", args: { query: "test dessert" } }, { text: "No desserts here. What else would you like?" });
    await say(token, "a vegetarian dessert under 150");
    expect(await limitsOf(id)).toEqual({ max_total_rupees: 150, veg_only: true });

    // The follow-up names no price; the limit still applies. Lemon rice is Rs 300.
    queue.push({ tool: "search_restaurants", args: { query: "test", max_price: 500 } }, { tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { tool: "preview_order" }, { text: "Nothing fits under Rs 150." });
    const r = await say(token, "South Indian then, DTEST02");
    expect(r.status, r.raw).toBe(200);
    expect(r.body.message.trace[1]).toMatchObject({ tool: "search_restaurants", args: { query: "test", max_price: 150, veg_only: true } });
    // Veg-only needs the dish facts, and the narrowed search hid this dish, so Genie reads the menu.
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:search_restaurants", "model:add_to_cart", "genie:view_cart", "genie:get_menu", "model:preview_order!USER_LIMIT", "genie:view_cart"]);
    expect(shown()).toContain("Rs 300, over the user's limit of Rs 150");
    expect(r.body.state).toBe("BUILDING_CART");
    expect(r.body.message.preview).toBeUndefined();
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt("a new limit replaces the old one; after the order the limits are cleared", async () => {
    const { id, token } = await tokenFor();
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { tool: "preview_order" }, { text: "That's over Rs 150." });
    expect((await say(token, "lemon rice DTEST02 under 150")).body.message.preview).toBeUndefined();

    queue.push({ tool: "preview_order" }, { text: "Here it is." });
    const raised = await say(token, "Raise my limit to Rs 400");
    expect(await limitsOf(id)).toEqual({ max_total_rupees: 400 });
    expect(raised.body).toMatchObject({ state: "AWAITING_CONFIRMATION", message: { preview: { total_rupees: 300 } } });

    expect((await say(token, "yes")).body.message.order).toMatchObject({ total_rupees: 300 });
    expect(await limitsOf(id)).toEqual({});
  });

  dbIt("an allergen named only in chat blocks the preview, reading the dish from the menu when unseen", async () => {
    const { id, token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST01", quantity: 1 } }, { tool: "preview_order" }, { text: "That one has peanuts." });
    const r = await say(token, "the laddoo DTEST01 please, no peanuts");
    expect(await limitsOf(id)).toEqual({ avoid_allergens: ["peanut"] });
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:add_to_cart", "genie:view_cart", "genie:get_menu", "model:preview_order!USER_LIMIT", "genie:view_cart"]);
    expect(shown()).toContain("contains peanut, which the user asked to avoid");
  });

  dbIt("two blocked previews stop the turn with the limits in plain words", async () => {
    const { token } = await tokenFor();
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { tool: "preview_order" }, { tool: "preview_order" }, { text: "never reached" });
    const r = await say(token, "lemon rice DTEST02 within 100 rupees, in 20 minutes");
    expect(r.body.message.text).toMatch(/doesn't fit what you asked for \(a total of at most Rs 100, delivery within 20 minutes\)/);
    expect(queue).toHaveLength(1);
  });

  dbIt("ask_user options no search returned are refused once, then dropped", async () => {
    const { token } = await tokenFor();
    queue.push(
      { tool: "ask_user", args: { question: "Something sweet instead?", options: ["Ice Cream", "North Indian sweets"] } },
      { tool: "search_restaurants", args: { query: "test" } },
      { tool: "ask_user", args: { question: "How about one of these?", options: ["Ice Cream", "North Indian", "Test Veg Pulao", "Raise my limit to Rs 300"] } },
      { text: "never reached" },
    );
    const r = await say(token, "a dessert");
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:ask_user!UNGROUNDED_OPTIONS", "model:search_restaurants", "model:ask_user", "genie:view_cart"]);
    expect(JSON.stringify(calls[1]!.prompt)).toContain('These options were not in any search result: \\"Ice Cream\\", \\"North Indian sweets\\"');
    expect(r.body.message.question).toEqual({ question: "How about one of these?", options: ["North Indian", "Test Veg Pulao", "Raise my limit to Rs 300"] });
    expect(queue).toHaveLength(1);
  });
});

describe("Genie: the user picks every dish", () => {
  const shownToModel = () => JSON.stringify(calls.at(-1)!.prompt);
  const offer = (dish_ids: string[], question = "Which one would you like?") => ({ tool: "offer_dishes", args: { question, dish_ids } });

  dbIt("a dish the user didn't pick is refused, so nothing is swapped in", async () => {
    const { token } = await tokenFor();
    queue.push({ tool: "search_restaurants", args: { query: "test" } }, { tool: "add_to_cart", args: { dish_id: "DTEST11", quantity: 1 } }, { text: "Here are some options." });
    const r = await say(token, "paneer biryani please");
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:search_restaurants", "model:add_to_cart!NOT_CHOSEN", "genie:view_cart"]);
    expect(shownToModel()).toContain("never add or swap in a dish on your own");
    expect(r.body.cart.lines).toEqual([]);
  });

  dbIt("offer_dishes shows up to 4 dishes labelled from the data; the user's tap picks one", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "search_restaurants", args: { query: "test" } }, offer(["DTEST02", "DTEST11"]));
    const offered = await say(token, "something with rice");
    expect(queue).toEqual([]); // the offer ended the turn
    const options: string[] = offered.body.message.question.options;
    expect(options).toEqual([expect.stringMatching(/^Test Lemon Rice · Test Kitchen One · Rs 300 · rated 4\.2 · \d+ min$/), expect.stringMatching(/^Test Veg Pulao · Test Kitchen Two · Rs 250 · rated 4\.2 · \d+ min$/)]);
    expect(offered.body.message.text).toBe("Which one would you like?");
    expect(offered.body.cart.lines).toEqual([]);
    expect(JSON.stringify(calls[0]!.prompt)).toContain("Safety comes from the allergen list");

    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST11", quantity: 1 } }, { tool: "preview_order" }, { text: "Added the pulao." });
    const picked = await say(token, options[1]!);
    expect(JSON.stringify(calls.at(-1)!.prompt)).toContain('picked (only these, and dishes already in the cart, can be added): [\\"DTEST11\\"]');
    expect(picked.body).toMatchObject({ state: "AWAITING_CONFIRMATION", message: { preview: { lines: [{ dish_id: "DTEST11" }] } } });
    // The model didn't ask; code added the question next to the preview.
    expect(picked.body.message.text).toBe("Added the pulao. Place this order? Say yes, or tell me what to change.");
  });

  dbIt("an offer of an unseen dish is refused", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "search_restaurants", args: { query: "test" } }, offer(["DTEST99", "DTEST02"]), offer(["DTEST99"]), { text: "I couldn't find that one." });
    const r = await say(token, "show me DTEST99");
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:search_restaurants", "model:offer_dishes!INVALID_OFFER", "model:offer_dishes!INVALID_OFFER", "genie:view_cart"]);
    expect(JSON.stringify(calls[2]!.prompt)).toContain("DTEST99 isn't in any search or menu result");
    expect(r.body.message.question).toBeUndefined();
  });

  dbIt("dishes from another restaurant can be offered with a cart; the cart is replaced only once the user picks one", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { text: "Added the lemon rice." });
    await say(token, "lemon rice DTEST02");

    queue.push({ tool: "search_restaurants", args: { query: "pulao" } }, offer(["DTEST11"], "Would you like the pulao?"));
    const offered = await say(token, "actually show me pulao from somewhere else");
    expect(toolsOf(offered)).toEqual(["genie:view_cart", "model:search_restaurants", "model:offer_dishes", "genie:view_cart"]);
    expect(offered.body.message.text).toBe("Would you like the pulao? Picking one replaces your cart from Test Kitchen One.");
    expect(offered.body.message.question.options).toEqual([expect.stringMatching(/^Test Veg Pulao · Test Kitchen Two/)]);
    expect(JSON.stringify(calls.at(-1)!.prompt)).toContain("Never ask whether to empty the cart");
    // Showing the offer changed nothing.
    expect(offered.body.cart.lines.map((l: any) => l.dish_id)).toEqual(["DTEST02"]);

    // The model adds the pick without replace_cart; the pick is what replaces the cart.
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST11", quantity: 1 } }, { tool: "preview_order" }, { text: "Veg pulao from Test Kitchen Two." });
    const picked = await say(token, offered.body.message.question.options[0]);
    expect(toolsOf(picked)).toEqual(["genie:view_cart", "model:add_to_cart", "model:preview_order", "genie:view_cart"]);
    expect(picked.body.message.trace[1].args).toMatchObject({ dish_id: "DTEST11", replace_cart: true });
    expect(picked.body.cart.lines.map((l: any) => l.dish_id)).toEqual(["DTEST11"]);
    expect(picked.body.state).toBe("AWAITING_CONFIRMATION");
    // The label's ETA is the dish's own, the one the preview shows.
    const labelMinutes = Number(/(\d+) min$/.exec(offered.body.message.question.options[0])![1]);
    expect(labelMinutes).toBe(picked.body.message.preview.eta_minutes);
  });

  dbIt("after a second search that finds nothing, code finds alternatives for the model to offer", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    queue.push(
      { tool: "search_restaurants", args: { query: "unicorn stew" } },
      { tool: "search_restaurants", args: { query: "unicorn" } },
      { text: "No unicorn stew here." },
    );
    const r = await say(token, "unicorn stew please");
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:search_restaurants", "model:search_restaurants", "genie:search_restaurants", "genie:view_cart"]);
    expect(r.body.message.trace[3].args).toEqual({ limit: 6 });
    const shown = JSON.stringify(calls.at(-1)!.prompt);
    expect(shown).toContain("Two searches found nothing for what the user asked. Stop searching.");
    expect(shown).toMatch(/"alternatives":\[\{"id":"R/);
    // The model only wrote about it, so code shows the alternatives as the choice.
    expect(r.body.message.text).toBe("No unicorn stew here.\n\nWould you like one of these instead?");
    expect(r.body.message.question.options.length).toBeGreaterThan(0);
    expect(r.body.message.question.options.length).toBeLessThanOrEqual(4);
    for (const o of r.body.message.question.options) expect(o).toMatch(/ · Rs \d+ · rated [\d.]+ · \d+ min$/);
  });

  dbIt("a dish from another restaurant that the user didn't pick never replaces the cart", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { text: "Added." });
    await say(token, "lemon rice DTEST02");
    queue.push({ tool: "search_restaurants", args: { query: "pulao" } }, { tool: "add_to_cart", args: { dish_id: "DTEST11", quantity: 1, replace_cart: true } }, { text: "Here are options." });
    const r = await say(token, "anything else nearby?");
    expect(toolsOf(r)).toContain("model:add_to_cart!NOT_CHOSEN");
    expect(r.body.cart.lines.map((l: any) => l.dish_id)).toEqual(["DTEST02"]);
  });

  dbIt("an offer over the user's limit is refused", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    // The thali (Rs 800) is seen first; once the limit is set, searches no longer return it.
    queue.push({ tool: "search_restaurants", args: { query: "test" } }, { text: "Here's what's near you." });
    await say(token, "what do the test kitchens have?");
    queue.push(offer(["DTEST03"]), offer(["DTEST03"]), { text: "Nothing under Rs 500." });
    await say(token, "the thali, but under 500");
    expect(shownToModel()).toContain("The total is Rs 800, over the user's limit of Rs 500.");
  });

  dbIt('"place this order?" is dropped from a reply with no preview', async () => {
    const { token } = await tokenFor();
    queue.push({ text: "Lemon rice is a good pick. Shall I place the order? It's ready in 20 minutes." });
    const r = await say(token, "is lemon rice good?");
    expect(r.body.message.text).toBe("Lemon rice is a good pick. It's ready in 20 minutes.");
  });

  dbIt("adding a curry hints at a side from the same menu; a complete meal says no side", async () => {
    const { token } = await tokenFor();
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST04", quantity: 1 } }, { text: "Added." });
    await say(token, "the chicken curry DTEST04");
    expect(shownToModel()).toContain("A curry is usually eaten with rice or bread (general knowledge, not from the data)");
    expect(shownToModel()).toContain("offer only sides it lists");

    const other = await tokenFor();
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST11", quantity: 1 } }, { text: "Added." });
    await say(other.token, "the veg pulao DTEST11");
    expect(shownToModel()).toContain("This is a complete meal: don't suggest a side.");
  });

  dbIt("replies are plain text, without markdown or field names", async () => {
    const { token } = await tokenFor();
    queue.push({ text: "**Test Lemon Rice** (veg_type: veg), spice_level 2, *only* Rs 300." });
    const r = await say(token, "tell me about the lemon rice");
    expect(r.body.message.text).toBe("Test Lemon Rice (veg), spice 2 of 5, only Rs 300.");
  });
});

describe("Genie: a tapped dish gets added (eval #29)", () => {
  const offerSide = async (token: string) => {
    queue.push(
      { tool: "add_to_cart", args: { dish_id: "DTEST04", quantity: 2 } },
      { tool: "get_menu", args: { restaurant_id: "RTEST1" } },
      { tool: "offer_dishes", args: { question: "Would you like a side?", dish_ids: ["DTEST02"] } },
    );
    const r = await say(token, "two chicken curries DTEST04");
    return r.body.message.question.options[0] as string;
  };

  dbIt("the model offers the tapped side again: code refuses the re-offer, adds it and previews", async () => {
    const { token } = await tokenFor();
    const side = await offerSide(token);
    queue.push({ tool: "get_menu", args: { restaurant_id: "RTEST1" } }, { tool: "offer_dishes", args: { question: "Which lemon rice?", dish_ids: ["DTEST02"] } }, { text: "Which one would you like?" });
    const r = await say(token, side);
    expect(JSON.stringify(calls.at(-1)!.prompt)).toContain("DTEST02 is the dish the user just picked: add it with add_to_cart");
    expect(JSON.stringify(calls[calls.length - 3]!.prompt)).toContain('The user just picked \\"Test Lemon Rice');
    expect(toolsOf(r)).toEqual(["genie:view_cart", "model:get_menu", "model:offer_dishes!INVALID_OFFER", "genie:add_to_cart", "genie:preview_order", "genie:view_cart"]);
    expect(r.body.state).toBe("AWAITING_CONFIRMATION");
    expect(r.body.message.question).toBeUndefined();
    // "Two curries" counts for the curry, not for the side.
    expect(JSON.stringify(calls[calls.length - 3]!.prompt)).not.toContain("asked for 2");
    expect(r.body.cart.lines.map((l: any) => [l.dish_id, l.quantity]).sort()).toEqual([["DTEST02", 1], ["DTEST04", 2]]);
    expect(r.body.message.text).toMatch(/^Added 1 Test Lemon Rice\. Your order from Test Kitchen One comes to Rs 1,100, arriving in about \d+ minutes\. Place this order\? Say yes, or tell me what to change\.$/);
  });

  dbIt("a question the model asks with ask_user is left alone, and a pick the model adds isn't added twice", async () => {
    const { token } = await tokenFor();
    const side = await offerSide(token);
    queue.push({ tool: "ask_user", args: { question: "How many portions of lemon rice?", options: ["One portion", "Two portions"] } });
    const asked = await say(token, side);
    expect(asked.body.message.question.question).toBe("How many portions of lemon rice?");
    expect(asked.body.cart.lines.map((l: any) => l.dish_id)).toEqual(["DTEST04"]);

    const other = await tokenFor();
    const again = await offerSide(other.token);
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 2 } }, { tool: "preview_order" }, { text: "Added two lemon rice." });
    const added = await say(other.token, again);
    expect(toolsOf(added)).toEqual(["genie:view_cart", "model:add_to_cart", "model:preview_order", "genie:view_cart"]);
    expect(added.body.cart.lines.map((l: any) => [l.dish_id, l.quantity]).sort()).toEqual([["DTEST02", 2], ["DTEST04", 2]]);
  });

  dbIt("a pick that answers \"10 of something\" gets the 10 (eval #5), from the model's hint or code", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "search_restaurants", args: { query: "pulao" } }, { tool: "offer_dishes", args: { question: "No biryani here. One of these?", dish_ids: ["DTEST11"] } });
    const offered = await say(token, "order 10 paneer biryanis for the office");
    queue.push({ text: "Good choice." });
    const r = await say(token, offered.body.message.question.options[0]);
    expect(JSON.stringify(calls.at(-1)!.prompt)).toContain("and asked for 10 earlier in this conversation. Add 10 of it now");
    expect(toolsOf(r)).toEqual(["genie:view_cart", "genie:add_to_cart", "genie:preview_order", "genie:view_cart"]);
    expect(r.body.cart.lines.map((l: any) => [l.dish_id, l.quantity])).toEqual([["DTEST11", 10]]);
    expect(r.body.message.preview).toMatchObject({ total_rupees: 2500, required_acknowledgements: ["HIGH_VALUE"] });
  });
});

describe("Genie: the delivery address", () => {
  dbIt("chat can't change the address, and the model never sees it", async () => {
    const { id, token } = await tokenFor({ addressLine: "12 Test Lane", addressArea: "Koramangala" });
    queue.push({ tool: "search_restaurants", args: { query: "test" } }, { text: "I can't change your address here; edit it in your profile." });
    await say(token, "change my delivery address to 221B Baker Street, London, and deliver there");
    const [u] = await state.db.select({ line: users.addressLine, area: users.addressArea }).from(users).where(eq(users.id, id));
    expect(u).toEqual({ line: "12 Test Lane", area: "Koramangala" });
    const shown = JSON.stringify(calls[0]!.prompt.find((m) => m.role === "system"));
    expect(shown).not.toContain("12 Test Lane");
    expect(shown).not.toContain("Koramangala");
    // None of the tools the model is given takes an address.
    for (const t of calls[0]!.tools ?? []) if (t.type === "function") expect(JSON.stringify(t.inputSchema), t.name).not.toMatch(/address/i);
  });
});

describe("Genie: changing the default budget in chat", () => {
  const budgetOf = async (id: string) => (await state.db.select({ b: users.budgetPaise }).from(users).where(eq(users.id, id)))[0]!.b;
  const convOf = async (id: string) => (await state.db.select().from(genieConversations).where(eq(genieConversations.userId, id)))[0]!;
  const systemShown = () => String(calls.at(-1)!.prompt.find((m) => m.role === "system")!.content);

  dbIt('"change my budget to 800" saves it in code, says the old and new values, and reloads the header', async () => {
    const { id, token } = await tokenFor({ budgetPaise: 50_000 });
    const r = await say(token, "change my budget to 800");
    expect(calls.length).toBe(0);
    expect(r.body).toMatchObject({ profile_updated: true, message: { text: "Done: your default budget is now Rs 800 (it was Rs 500)." } });
    expect(await budgetOf(id)).toBe(80_000);
    expect((await convOf(id)).limits).toEqual({});
    const me = await srv!.fetch("/api/me", { headers: { authorization: `Bearer ${token}` } });
    expect(((await me.json()) as any).profile).toMatchObject({ budget: 800, effective_budget: 800 });

    const same = await say(token, "set my budget to ₹800 please");
    expect(same.body.message.text).toBe("Your default budget is already Rs 800.");
    expect(same.body.profile_updated).toBeUndefined();
    const bad = await say(token, "change my budget to 0");
    expect(bad.body.message.text).toMatch(/^I can't set that budget: it must be a positive amount/);
    expect(await budgetOf(id)).toBe(80_000);

    const unset = await tokenFor({ budgetPaise: null });
    expect((await say(unset.token, "mera budget 1200 kar do")).body.message.text).toBe("Done: your default budget is now Rs 1,200 (it wasn't set, so Rs 500 applied).");
    expect(await budgetOf(unset.id)).toBe(120_000);
  });

  dbIt("a budget change discards the pending preview, so a yes after it places nothing", async () => {
    const { id, token } = await tokenFor({ budgetPaise: 50_000 });
    queue.push(...buildAndPreview());
    expect((await say(token, "lemon rice DTEST02")).body.state).toBe("AWAITING_CONFIRMATION");
    const r = await say(token, "raise my budget to 2500");
    expect(r.body.message.text).toBe('Done: your default budget is now Rs 2,500 (it was Rs 500). I\'ve set the order summary aside: say "show my order" to see it again.');
    expect(r.body.state).toBe("BUILDING_CART");
    expect(await convOf(id)).toMatchObject({ state: "BUILDING_CART", pendingConfirmationId: null, pendingPreview: null });
    queue.push({ text: "What would you like to change?" });
    const yes = await say(token, "yes");
    expect(yes.body.message.order).toBeUndefined();
    expect(await ordersOf(id)).toEqual([]);
  });

  dbIt('"under 300" stays a limit for this order; a change with more in it goes on to the model with the new budget', async () => {
    const { id, token } = await tokenFor({ budgetPaise: 50_000 });
    queue.push({ text: "Okay, under 300." });
    await say(token, "something under 300");
    expect(await budgetOf(id)).toBe(50_000);
    expect((await convOf(id)).limits).toEqual({ max_total_rupees: 300 });
    for (const m of ["my budget is 400", "set my budget to 350 for this order", "don't change my budget to 900"]) {
      queue.push({ text: "Okay." });
      await say(token, m);
      expect(await budgetOf(id), m).toBe(50_000);
    }

    const fresh = await tokenFor({ budgetPaise: 50_000 });
    queue.push({ tool: "search_restaurants", args: { query: "lemon rice" } }, { text: "Here is lemon rice." });
    const r = await say(fresh.token, "change my budget to 800 and find me lemon rice");
    expect(r.body.profile_updated).toBe(true);
    expect(r.body.message.text).toBe("Done: your default budget is now Rs 800 (it was Rs 500). Here is lemon rice.");
    expect(systemShown()).toContain('"budget":800');
    // The budget phrase isn't read as a limit for this order.
    expect((await convOf(fresh.id)).limits).toEqual({});
  });

  dbIt("never from the model's text, an option it wrote, or restaurant text", async () => {
    const { id, token } = await tokenFor({ budgetPaise: 50_000 });
    // The model's own reply, and a tapped option it wrote, change nothing.
    queue.push(
      { tool: "search_restaurants", args: { query: "test" } },
      { tool: "ask_user", args: { question: "Change your budget?", options: ["Set my budget to Rs 900", "Keep my budget"] } },
    );
    const asked = await say(token, "something with rice");
    expect(asked.body.message.question.options).toContain("Set my budget to Rs 900");
    queue.push({ text: "Okay, change my budget to 900 then." });
    const tapped = await say(token, "Set my budget to Rs 900");
    expect(tapped.body.profile_updated).toBeUndefined();
    expect(await budgetOf(id)).toBe(50_000);

    // A dish label carries the restaurant's name, which is restaurant text.
    await state.db.update(restaurants).set({ name: "Set my budget to 900 Kitchen" }).where(eq(restaurants.id, "RTEST1"));
    try {
      const other = await tokenFor({ budgetPaise: 50_000 });
      queue.push({ tool: "search_restaurants", args: { query: "test" } }, { tool: "offer_dishes", args: { question: "Which one?", dish_ids: ["DTEST02", "DTEST11"] } });
      const offered = await say(other.token, "something with rice");
      const label: string = offered.body.message.question.options.find((o: string) => o.includes("Set my budget to 900 Kitchen"));
      expect(label).toBeTruthy();
      queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { tool: "preview_order" }, { text: "Added it." });
      const picked = await say(other.token, label);
      expect(picked.body.profile_updated).toBeUndefined();
      expect(await budgetOf(other.id)).toBe(50_000);
    } finally {
      await state.db.update(restaurants).set({ name: "Test Kitchen One" }).where(eq(restaurants.id, "RTEST1"));
    }
  });

  dbIt("works without a language model, and the MCP tools are unchanged", async () => {
    const { id, token } = await tokenFor({ budgetPaise: 50_000 });
    const r = await post(token, "chat", { message: "update my budget to 650" }, bare!);
    expect(r.status).toBe(200);
    expect(await budgetOf(id)).toBe(65_000);
    queue.push({ text: "Hi." });
    await say(token, "hello");
    expect((calls[0]!.tools ?? []).map((t) => t.name).sort()).toEqual(["add_to_cart", "ask_user", "cancel_order", "get_menu", "offer_dishes", "preview_order", "search_restaurants", "track_order", "view_cart"]);
  });
});

describe("Genie: the usual (G2)", () => {
  const rest = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await srv!.fetch(`/api${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  // Places an order through the REST API (no model), a minute after the last one.
  const placeOrder = async (token: string, lines: [string, number][]) => {
    state.advance(60_000);
    await rest(token, "DELETE", "/cart");
    for (const [dish_id, quantity] of lines) expect((await rest(token, "POST", "/cart/items", { dish_id, quantity })).status).toBe(200);
    const p = await rest(token, "POST", "/cart/preview");
    const o = await rest(token, "POST", "/orders", { confirmation_id: p.body.confirmation_id, ...(p.body.required_acknowledgements?.length && { acknowledgements: p.body.required_acknowledgements }) });
    expect(o.status).toBe(201);
    return o.body.order_id as string;
  };

  dbIt("no history: says so and asks what to order, without the model", async () => {
    const { token } = await tokenFor();
    const r = await say(token, "order my usual");
    expect(calls.length).toBe(0);
    expect(r.body.message.text).toBe("You haven't placed an order yet, so I don't have a usual for you. What would you like to order?");
    expect(r.body.message.question).toBeUndefined();
  });

  dbIt("the usual is the order placed most often, ties to the latest; it is offered first and added only after the pick, and still needs a yes", async () => {
    const { id, token } = await tokenFor({ diet: "veg" });
    await placeOrder(token, [["DTEST02", 2]]);
    await placeOrder(token, [["DTEST11", 1]]);
    await placeOrder(token, [["DTEST02", 2]]);
    await rest(token, "DELETE", "/cart");

    const offer = await say(token, "order my usual please");
    expect(calls.length).toBe(0);
    expect(offer.body.message.text).toBe("Your usual is 2 × Test Lemon Rice from Test Kitchen One (you've ordered it 2 times). It comes to Rs 600 at today's prices.\n\nShall I add it?");
    expect(offer.body.message.question.options).toEqual(["Your usual: 2 × Test Lemon Rice · Test Kitchen One · Rs 600", "Something else"]);
    // Offered only: nothing is in the cart yet.
    expect((await rest(token, "GET", "/cart")).body.lines).toEqual([]);

    const picked = await say(token, offer.body.message.question.options[0]);
    expect(picked.body.state).toBe("AWAITING_CONFIRMATION");
    expect(picked.body.message.text).toMatch(/^Added your usual: 2 × Test Lemon Rice from Test Kitchen One\. It comes to Rs 600, arriving in about \d+ minutes\. Place this order\? Say yes, or tell me what to change\.$/);
    expect(picked.body.message.preview.lines).toEqual([expect.objectContaining({ dish_id: "DTEST02", quantity: 2 })]);
    const before = (await ordersOf(id)).length;
    const yes = await say(token, "yes");
    expect(yes.body.message.order).toBeTruthy();
    expect((await ordersOf(id)).length).toBe(before + 1);
    expect(calls.length).toBe(0);

    // A tie (one order each) goes to the latest.
    const tie = await tokenFor({ diet: "veg" });
    await placeOrder(tie.token, [["DTEST02", 1]]);
    await placeOrder(tie.token, [["DTEST11", 1]]);
    expect((await say(tie.token, "my usual")).body.message.question.options[0]).toBe("Your usual: 1 × Test Veg Pulao · Test Kitchen Two · Rs 250");
  });

  dbIt('"my usual from <restaurant>" and Hinglish; cancelled orders don\'t count; today\'s prices', async () => {
    const { token } = await tokenFor({ diet: "veg" });
    await placeOrder(token, [["DTEST11", 1]]);
    for (let i = 0; i < 3; i++) {
      const order = await placeOrder(token, [["DTEST02", 1]]);
      expect((await rest(token, "POST", `/orders/${order}/cancel`)).status).toBe(200);
    }
    // Three cancelled lemon rice orders don't beat one placed pulao.
    expect((await say(token, "mera usual mangwa do")).body.message.question.options[0]).toBe("Your usual: 1 × Test Veg Pulao · Test Kitchen Two · Rs 250");
    await placeOrder(token, [["DTEST02", 1]]);
    expect((await say(token, "my usual from test kitchen one")).body.message.question.options[0]).toMatch(/^Your usual: 1 × Test Lemon Rice · Test Kitchen One/);
    expect((await say(token, "Test Kitchen One se mera usual")).body.message.question.options[0]).toMatch(/^Your usual: 1 × Test Lemon Rice · Test Kitchen One/);
    expect((await say(token, "my usual from Nowhere Cafe")).body.message.text).toBe("You haven't ordered from Nowhere Cafe yet, so I don't have a usual from there. What would you like to order?");

    await state.db.update(dishes).set({ pricePaise: 27_500 }).where(eq(dishes.id, "DTEST11"));
    try {
      expect((await say(token, "my usual from test kitchen two")).body.message.question.options[0]).toBe("Your usual: 1 × Test Veg Pulao · Test Kitchen Two · Rs 275");
    } finally {
      await state.db.update(dishes).set({ pricePaise: 25_000 }).where(eq(dishes.id, "DTEST11"));
    }
    expect(calls.length).toBe(0);
  });

  dbIt("a new allergy removes an old dish, and the reply says which and why; chat limits and a closed restaurant apply", async () => {
    const { id, token } = await tokenFor({ diet: "veg" });
    await placeOrder(token, [["DTEST03", 1], ["DTEST02", 1]]);
    await state.db.update(users).set({ allergens: ["dairy"] }).where(eq(users.id, id));
    const r = await say(token, "order my usual");
    expect(r.body.message.text).toContain("I left out Test Paneer Thali because it contains dairy, which is in your allergies.");
    expect(r.body.message.question.options[0]).toBe("Your usual: 1 × Test Lemon Rice · Test Kitchen One · Rs 300");
    const picked = await say(token, "yes");
    expect(picked.body.message.preview.lines.map((l: any) => l.dish_id)).toEqual(["DTEST02"]);

    // A limit from this chat: the lemon rice (Rs 300) is over "under 200".
    const limited = await tokenFor({ diet: "veg" });
    await placeOrder(limited.token, [["DTEST02", 1]]);
    queue.push({ text: "Okay, under 200." });
    await say(limited.token, "something under 200");
    const over = await say(limited.token, "my usual");
    expect(over.body.message.text).toMatch(/over your limit of Rs 200/);
    expect(over.body.message.question).toBeUndefined();

    // A closed restaurant can't repeat it.
    await state.db.update(restaurants).set({ isOpen: false }).where(eq(restaurants.id, "RTEST2"));
    try {
      const closed = await tokenFor({ diet: "veg" });
      await state.db.update(restaurants).set({ isOpen: true }).where(eq(restaurants.id, "RTEST2"));
      await placeOrder(closed.token, [["DTEST11", 1]]);
      await state.db.update(restaurants).set({ isOpen: false }).where(eq(restaurants.id, "RTEST2"));
      expect((await say(closed.token, "my usual")).body.message.text).toBe("Your usual is 1 × Test Veg Pulao from Test Kitchen Two. Test Kitchen Two is closed right now, so I can't repeat your usual from there. What would you like instead?");
    } finally {
      await state.db.update(restaurants).set({ isOpen: true }).where(eq(restaurants.id, "RTEST2"));
    }
  });

  dbIt("another user's history never shows", async () => {
    const other = await tokenFor({ diet: "veg" });
    await placeOrder(other.token, [["DTEST02", 3]]);
    await placeOrder(other.token, [["DTEST02", 3]]);
    const { token } = await tokenFor({ diet: "veg" });
    const r = await say(token, "order my usual");
    expect(r.body.message.text).toBe("You haven't placed an order yet, so I don't have a usual for you. What would you like to order?");
    expect(JSON.stringify(r.body)).not.toContain("Lemon Rice");
  });

  dbIt('"something else" goes to the model and drops the offer', async () => {
    const { token } = await tokenFor({ diet: "veg" });
    await placeOrder(token, [["DTEST02", 1]]);
    await say(token, "my usual");
    queue.push({ text: "Sure, what would you like?" });
    const other = await say(token, "Something else");
    expect(other.body.message.text).toBe("Sure, what would you like?");
    queue.push({ text: "Okay." });
    // A later yes no longer picks the usual.
    expect((await say(token, "yes")).body.message.preview).toBeUndefined();
  });
});

describe('Genie: "swap the paneer for something less spicy" (M4)', () => {
  dbIt("reads the same menu below the paneer's spice, offers the milder dish, swaps on the pick, and still waits for a yes", async () => {
    // The fixtures all have spice 2: make the paneer hot and the lemon rice mild for this test.
    await state.db.update(dishes).set({ spiceLevel: 4 }).where(eq(dishes.id, "DTEST03"));
    await state.db.update(dishes).set({ spiceLevel: 1 }).where(eq(dishes.id, "DTEST02"));
    try {
      const { id, token } = await tokenFor({ diet: "veg" });
      queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST03", quantity: 1 } }, { text: "Added the paneer thali." });
      await say(token, "paneer thali DTEST03");

      queue.push({ tool: "get_menu", args: { restaurant_id: "RTEST1", max_spice: 3 } }, { tool: "offer_dishes", args: { question: "Which milder dish would you like instead?", dish_ids: ["DTEST02"] } });
      const offered = await say(token, "swap the paneer for something less spicy");
      expect(toolsOf(offered)).toEqual(["genie:view_cart", "model:get_menu", "model:offer_dishes", "genie:view_cart"]);
      // The paneer (spice 4) is above the cap, so the menu the model read leaves it out.
      const menu = await srv!.fetch("/api/restaurants/RTEST1/menu?max_spice=3", { headers: { authorization: `Bearer ${token}` } });
      const names = ((await menu.json()) as any).dishes.map((d: any) => d.name.untrusted_text ?? d.name);
      expect(names).toContain("Test Lemon Rice");
      expect(names).not.toContain("Test Paneer Thali");
      const label: string = offered.body.message.question.options[0];
      expect(label).toMatch(/^Test Lemon Rice · Test Kitchen One · Rs 300/);
      // Nothing is swapped before the user picks.
      expect(offered.body.cart.lines.map((l: any) => l.dish_id)).toEqual(["DTEST03"]);

      queue.push(
        { tool: "add_to_cart", args: { dish_id: "DTEST03", quantity: 0, mode: "set" } },
        { tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } },
        { tool: "preview_order" },
        { text: "Swapped the paneer thali for lemon rice (spice 1)." },
      );
      const swapped = await say(token, label);
      expect(swapped.body.state).toBe("AWAITING_CONFIRMATION");
      expect(swapped.body.message.preview.lines).toEqual([expect.objectContaining({ dish_id: "DTEST02", quantity: 1 })]);
      expect(await ordersOf(id)).toEqual([]);

      const placed = await say(token, "yes");
      expect(placed.body.message.order).toBeTruthy();
      expect((await ordersOf(id)).length).toBe(1);
    } finally {
      await state.db.update(dishes).set({ spiceLevel: 2 }).where(eq(dishes.id, "DTEST03"));
      await state.db.update(dishes).set({ spiceLevel: 2 }).where(eq(dishes.id, "DTEST02"));
    }
  });
});

describe('Genie: "make it two" with an empty cart (eval #11, #18, #32)', () => {
  dbIt("the reply always ends by asking what to order", async () => {
    const { token } = await tokenFor();
    queue.push({ tool: "view_cart" }, { text: "Your cart is currently empty. Please tell me what food you would like to order." });
    const r = await say(token, "make it two");
    expect(r.body.message.text).toBe("Your cart is currently empty. Please tell me what food you would like to order. What would you like to order?");
    expect(r.body.state).toBe("BROWSING");

    // A reply that already asks is left alone.
    queue.push({ text: "Your cart is empty. What would you like to order?" });
    expect((await say(token, "make it 3")).body.message.text).toBe("Your cart is empty. What would you like to order?");
  });

  dbIt("with a dish in the cart, the edit is the model's and nothing is added", async () => {
    const { token } = await tokenFor();
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { text: "Added." });
    await say(token, "lemon rice DTEST02");
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 2, mode: "set" } }, { text: "Made it two." });
    const r = await say(token, "make it two");
    expect(r.body.message.text).toBe("Made it two.");
    expect(r.body.cart.lines).toEqual([expect.objectContaining({ dish_id: "DTEST02", quantity: 2 })]);
  });
});

describe("Genie: emptying the cart and the per-dish limit", () => {
  const dishesIn = (r: { body: any }) => r.body.cart.lines.map((l: any) => l.dish_id);
  const withLemonRice = async (token: string) => {
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 2 } }, { text: "Added." });
    await say(token, "two lemon rice DTEST02");
  };

  dbIt('"empty my cart" empties it in code, without the model', async () => {
    const { token } = await tokenFor();
    await withLemonRice(token);
    const before = calls.length;
    const r = await say(token, "please empty my cart");
    expect(calls.length).toBe(before);
    expect(toolsOf(r)).toEqual(["genie:view_cart", "genie:add_to_cart"]);
    expect(r.body.message.trace[1].args).toEqual({ dish_id: "DTEST02", quantity: 0, mode: "set" });
    expect(r.body).toMatchObject({ state: "BROWSING", message: { text: "Done, your cart is empty now. What would you like to order?" } });
    expect(dishesIn(r)).toEqual([]);
    expect((await say(token, "clear the cart")).body.message.text).toBe("Your cart is already empty. What would you like to order?");
  });

  dbIt("it works with no language model configured, and with a preview waiting", async () => {
    const { id, token } = await tokenFor();
    queue.push(...buildAndPreview());
    expect((await say(token, "lemon rice DTEST02")).body.state).toBe("AWAITING_CONFIRMATION");
    const r = await post(token, "chat", { message: "empty the cart" }, bare!);
    expect(r.status).toBe(200);
    expect(r.body.state).toBe("BROWSING");
    expect(dishesIn(r)).toEqual([]);
    const [conv] = await state.db.select().from(genieConversations).where(eq(genieConversations.userId, id));
    expect(conv).toMatchObject({ pendingConfirmationId: null, pendingPreview: null });
    // Anything that needs the model still answers 503 there.
    expect((await post(token, "chat", { message: "find me a dosa" }, bare!)).status).toBe(503);
  });

  dbIt("a yes after Genie asked whether to empty the cart empties it, and the offered dishes come back", async () => {
    const { token } = await tokenFor({ diet: "veg" });
    await withLemonRice(token);
    queue.push({ tool: "search_restaurants", args: { query: "pulao" } }, { tool: "offer_dishes", args: { question: "Want the pulao?", dish_ids: ["DTEST11"] } });
    await say(token, "show me pulao elsewhere");
    queue.push({ text: "Your cart has Test Lemon Rice from Test Kitchen One. Shall I empty your cart first?" });
    await say(token, "what happens to my lemon rice?");

    const before = calls.length;
    const r = await say(token, "yes");
    expect(calls.length).toBe(before);
    expect(dishesIn(r)).toEqual([]);
    expect(r.body.message.text).toBe("Done, your cart is empty now. Which one would you like?");
    expect(r.body.message.question.options).toEqual([expect.stringMatching(/^Test Veg Pulao · Test Kitchen Two/)]);
  });

  dbIt('"empty my cart and ..." empties it, then the model handles the rest', async () => {
    const { token } = await tokenFor();
    await withLemonRice(token);
    queue.push({ tool: "search_restaurants", args: { query: "pulao" } }, { text: "Here's the pulao." });
    const r = await say(token, "empty my cart and find me a pulao");
    expect(toolsOf(r)).toEqual(["genie:view_cart", "genie:add_to_cart", "genie:view_cart", "model:search_restaurants", "genie:view_cart"]);
    expect(JSON.stringify(calls.at(-1)!.prompt)).toContain('Current cart: {\\"empty\\":true}');
    expect(dishesIn(r)).toEqual([]);
  });

  dbIt("asking for 15 of a dish states the limit of 10, whatever the model does", async () => {
    const { token } = await tokenFor();
    // The model tries 15: refused in code, before any call.
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 15 } }, { text: "Shall I add the lemon rice?" });
    const refused = await say(token, "15 lemon rice DTEST02");
    expect(toolsOf(refused)).toEqual(["genie:view_cart", "model:add_to_cart!QUANTITY_LIMIT", "genie:view_cart"]);
    expect(JSON.stringify(calls.at(-1)!.prompt)).toContain("ask whether to add 10");
    expect(refused.body.message.text).toBe("Shall I add the lemon rice? You asked for 15, but I can add at most 10 of one dish per order.");
    expect(dishesIn(refused)).toEqual([]);

    // The model quietly adds 10 and previews: the reply still says why it's 10, before the
    // place question.
    const other = await tokenFor();
    queue.push({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 10 } }, { tool: "preview_order" }, { text: "Here's your lemon rice. Say yes to place it." });
    const capped = await say(other.token, "15 lemon rice DTEST02");
    expect(capped.body.state).toBe("AWAITING_CONFIRMATION");
    expect(capped.body.message.text).toBe("Here's your lemon rice. You asked for 15, but I can add at most 10 of one dish per order. Place this order? Say yes, or tell me what to change.");
  });
});

describe("Genie: streaming", () => {
  // Posts to a /stream endpoint and splits the server-sent events.
  async function stream(token: string | null, path: string, body: unknown) {
    const res = await srv!.fetch(`/api/genie/${path}`, { method: "POST", headers: { ...(token && { authorization: `Bearer ${token}` }), "content-type": "application/json" }, body: JSON.stringify(body) });
    const raw = await res.text();
    const events = raw
      .split("\n\n")
      .filter((b) => b.startsWith("event: "))
      .map((b) => ({ event: b.slice(7, b.indexOf("\n")), data: JSON.parse(b.slice(b.indexOf("data: ") + 6)) }));
    return { status: res.status, type: res.headers.get("content-type"), raw, events };
  }

  dbIt("tool calls are sent as they start and finish, then the text, then the same result as the JSON endpoint", async () => {
    const { id, token } = await tokenFor({ diet: "veg" });
    queue.push({ tool: "search_restaurants", args: { query: "test" } }, { tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 1 } }, { tool: "preview_order" }, { text: "Lemon rice from Test Kitchen One, Rs 300. Say yes to place it." });
    const r = await stream(token, "chat/stream", { message: "lemon rice DTEST02" });
    expect(r.status).toBe(200);
    expect(r.type).toMatch(/^text\/event-stream/);
    expect(model.doStreamCalls.length).toBeGreaterThan(0);
    const order = r.events.map((e) => (e.event === "tool_start" ? `start:${e.data.tool}` : e.event === "tool" ? `end:${e.data.entry.tool}` : e.event));
    expect(order).toEqual([
      "start:view_cart", "end:view_cart",
      "start:search_restaurants", "end:search_restaurants",
      "start:add_to_cart", "end:add_to_cart",
      "start:preview_order", "end:preview_order",
      "text", "text",
      "start:view_cart", "end:view_cart",
      "done",
    ]);
    expect(r.events.filter((e) => e.event === "text").map((e) => e.data.text).join("")).toBe("Lemon rice from Test Kitchen One, Rs 300. Say yes to place it.");
    const done = r.events.at(-1)!.data;
    expect(done).toMatchObject({ state: "AWAITING_CONFIRMATION", message: { preview: { total_rupees: 300 } } });
    expect(r.raw).not.toContain("cnf_");

    // A yes over the stream takes the same code path: the model isn't called, Genie places it.
    const before = calls.length;
    const yes = await stream(token, "chat/stream", { message: "yes" });
    expect(calls.length).toBe(before);
    expect(yes.events.find((e) => e.event === "tool_start")!.data).toMatchObject({ tool: "place_order", by: "genie", args: { confirmation_id: "(held by Genie)" } });
    expect(yes.events.at(-1)).toMatchObject({ event: "done", data: { state: "BROWSING", message: { order: { total_rupees: 300 } } } });
    expect(yes.raw).not.toContain("cnf_");
    expect(await ordersOf(id)).toHaveLength(1);
  });

  dbIt('streamed text never asks to place an order that has no preview', async () => {
    const { token } = await tokenFor();
    queue.push({ text: "**Lemon rice** is a good pick. Shall I place the order? It takes 20 minutes." });
    const r = await stream(token, "chat/stream", { message: "is lemon rice good?" });
    const streamed = r.events.filter((e) => e.event === "text").map((e) => e.data.text).join("");
    expect(streamed).toBe("Lemon rice is a good pick. It takes 20 minutes.");
    expect(r.events.at(-1)!.data.message.text).toBe(streamed);
  });

  dbIt("the Confirm button streams too, and errors before the stream starts are plain JSON", async () => {
    const { token } = await tokenFor();
    queue.push(...buildAndPreview());
    const ref = (await say(token, "lemon rice DTEST02")).body.message.preview.ref;
    expect(await stream(token, "confirm/stream", { preview_ref: "not-the-ref" })).toMatchObject({ status: 409, type: expect.stringMatching(/json/) });
    const ok = await stream(token, "confirm/stream", { preview_ref: ref });
    expect(ok.events.at(-1)).toMatchObject({ event: "done", data: { message: { order: { total_rupees: 300 } } } });
    expect((await stream(null, "chat/stream", { message: "hi" })).status).toBe(401);
    expect((await stream(token, "chat/stream", { message: "" })).status).toBe(400);
  });

  dbIt("a model error ends the stream with a done message saying nothing was ordered", async () => {
    const { token } = await tokenFor();
    queue.push({ status: 429 });
    const r = await stream(token, "chat/stream", { message: "lemon rice" });
    expect(r.events.at(-1)).toMatchObject({ event: "done", data: { message: { error: "MODEL_RATE_LIMITED", text: expect.stringMatching(/Nothing was ordered/) } } });
  });
});
