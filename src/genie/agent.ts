import { randomBytes } from "node:crypto";
import { jsonSchema, stepCountIs, streamText, tool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { and, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import type { AuthUser } from "../auth/tokens";
import type { Db } from "../db/client";
import { genieConversations, genieMessages, orderItems, orders, restaurants, users } from "../db/schema";
import { HttpError } from "../http/errors";
import { DEFAULT_BUDGET_PAISE, MAX_BUDGET_RUPEES, profileResponse } from "../profile";
import { budgetChange, nothingButBudget, type BudgetChange } from "./budget";
import { agreesToEmpty, asksToEmptyCart, editsCart, MAX_PER_DISH, mentionsPerDishLimit, nothingButEmpty, perDishLimitNote, portionsAsked, tooManyOfOne, wantsEmptyCart } from "./cartRules";
import { labelFor, MAX_OFFERED, NO_CHOICES, resolveChoice, updateChoices, type Choices, type OfferedDish } from "./choices";
import { ungrounded, vocabulary } from "./grounding";
import { checkCart, hasLimits, narrowSearch, updateLimits, type CartFacts, type DishFacts, type Limits } from "./limits";
import { isConfirmation } from "./matcher";
import { openMcp, type GenieMcp, type McpCallResult } from "./mcp";
import { systemPrompt } from "./prompt";
import { asksToPlace, pairingHint, plainText, sentenceStream, withoutPlaceQuestion } from "./replies";
import { pickUsual, usualRequest, type PastOrder, type Usual, type UsualRequest } from "./usual";

// Genie: one turn per user message (PLAN "Genie agent design", without streaming).
//
// The model may search, read menus, edit the cart, preview, track and cancel, all through
// the MCP tools with the user's token. It never sees place_order or a confirmation id.
// When a turn ends with a successful preview, the id is stored here and the state becomes
// AWAITING_CONFIRMATION. The next message is checked by the deterministic matcher: a yes
// (or the Confirm button with the current preview's ref) makes this code call place_order.
// Anything else discards the preview and goes back to the model. HIGH_VALUE needs a second
// yes before the acknowledgement is passed.
//
// More rules live in code, not in the prompt:
// - Limits the user states ("under 150", "in 30 minutes", "no peanuts") are kept across
//   turns, narrow every search and are checked against the cart before preview_order runs
//   (limits.ts).
// - Genie adds only dishes the user picked: the model shows up to 4 with offer_dishes,
//   whose labels code builds from the data, and add_to_cart refuses any other dish that
//   isn't already in the cart (choices.ts).
// - ask_user options may name only dishes, restaurants or cuisines a search returned
//   (grounding.ts).
// - Replies are plain text, and ask to place the order only while a preview is shown
//   (replies.ts).
// - "Empty my cart", or a yes when Genie asked whether to, empties the cart here. Offers may
//   come from any restaurant; picking a dish from another one replaces the cart, which the
//   offer says, and only the pick does it. Asking for more than 10 of a dish gets the
//   limit stated in the reply (cartRules.ts).
// - "Change my budget to 800" saves a new default budget on the profile, read from the
//   user's own message only, never from a tapped option or dish label (budget.ts).
// - "Order my usual" (G2) is answered in code from this user's own past orders: the usual is
//   offered first, filtered by the profile, open status and limits at today's prices, and
//   added and previewed only after the user picks it (usual.ts).

export type GenieState = "BROWSING" | "BUILDING_CART" | "AWAITING_CONFIRMATION";

export type TraceEntry = { tool: string; args: Record<string, unknown>; ok: boolean; summary: string; by: "model" | "genie"; error_code?: string };

export type PreviewCard = {
  ref: string;
  restaurant: { id: string; name: string } | null;
  lines: { dish_id: string; name: string; quantity: number; line_total_rupees: number }[];
  total_rupees: number;
  eta_minutes: number | null;
  warnings: { code: string; message: string }[];
  required_acknowledgements: string[];
  expires_at: string;
  high_value_confirmed: boolean;
};

export type OrderCard = { order_id: string; status: string; restaurant: string; total_rupees: number; eta_minutes: number; expected_delivery_at: string };

export type MessageData = {
  trace?: TraceEntry[];
  preview?: PreviewCard;
  question?: { question: string; options: string[] };
  order?: OrderCard;
  model?: string;
  usage?: { input_tokens: number; output_tokens: number };
  steps?: number;
  latency_ms?: number;
  error?: string;
};

export type GenieMessage = { id: string; role: "user" | "assistant"; text: string; created_at: string } & MessageData;

// What a turn reports while it runs, for the streaming endpoint. A tool call is announced
// when it starts and again with its result; text comes a sentence at a time, already
// cleaned like the final reply. "text_reset" drops text from a step that then called a
// tool. The final message (the same TurnResult the JSON endpoint returns) replaces it all.
export type GenieEvent =
  | { type: "tool_start"; tool: string; args: Record<string, unknown>; by: TraceEntry["by"] }
  | { type: "tool"; entry: TraceEntry }
  | { type: "text"; text: string }
  | { type: "text_reset" };
export type Emit = (event: GenieEvent) => void;
// profile_updated: the turn changed the profile (a new default budget), so the UI reloads it.
export type TurnResult = { message: GenieMessage; state: GenieState; cart: Record<string, any> | null; profile_updated?: boolean };
export type ConversationView = { state: GenieState; messages: GenieMessage[]; pending_preview: PreviewCard | null };

export type GenieDeps = {
  db: Db;
  // Undefined when no API key is configured: chat answers 503, confirming still works.
  model?: LanguageModel;
  modelId?: string;
  providerOptions?: Parameters<typeof streamText>[0]["providerOptions"];
  // Resolved per turn, so tests can point it at a server started on a random port.
  mcpUrl: () => string;
  turnTimeoutMs?: number;
};

// The tools the model may call. place_order is deliberately absent.
export const MODEL_TOOLS = ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "track_order", "cancel_order"] as const;
export const MAX_STEPS = 8;
export const TURN_TIMEOUT_MS = 45_000;
const HISTORY_LIMIT = 16;
const SEEN_LIMIT = 30;
export const MAX_MESSAGE_LENGTH = 1000;
const LAST_STEP_NOTE = "You have used all your tool calls for this turn. Reply to the user now in 1 to 3 sentences: say what you found or what isn't available, and suggest one next step.";

// The first five fields go into the prompt; the rest are for the limit check and grounding.
type SeenDish = {
  id: string;
  name: string;
  price_rupees: number;
  spice_level: number;
  restaurant_id: string;
  restaurant_name?: string;
  cuisine?: string;
  veg_type?: string;
  allergens?: string[] | null;
  // The restaurant's rating and delivery time, and whether it takes orders now.
  rating?: number;
  eta_min?: number | null;
  orderable?: boolean;
};
type Conversation = typeof genieConversations.$inferSelect;
// The usual Genie offered, waiting for the user to pick it.
type OfferedUsual = { label: string; restaurant_id: string; restaurant_name: string; lines: { dish_id: string; name: string; quantity: number }[] };
type ChoicesWithUsual = Choices & { usual?: OfferedUsual };
const USUAL_OTHER = "Something else";

const txt = (v: unknown): string => (v && typeof v === "object" && "untrusted_text" in v ? String((v as { untrusted_text: unknown }).untrusted_text) : String(v ?? ""));
const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// Rupees with Indian digit grouping, as in "Rs 2,288" or "Rs 1,00,000".
const rs = (n: number) => n.toLocaleString("en-IN");

// Keys the model never needs: they cost tokens (paise duplicates, timelines) or carry
// restaurant prose (descriptions) it has no use for.
const DROP_KEYS = new Set(["description", "open_hours_note", "sim_speed", "remaining_seconds", "history"]);
function compactForModel(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(compactForModel);
  if (v && typeof v === "object") {
    if ("untrusted_text" in v) return v;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (DROP_KEYS.has(k) || k.endsWith("_paise")) continue;
      if (k === "verdict" && (val as { ok?: boolean })?.ok) continue;
      out[k] = compactForModel(val);
    }
    return out;
  }
  return v;
}

function cartForPrompt(cart: Record<string, any> | null) {
  if (!cart || !cart.lines?.length) return { empty: true };
  return {
    restaurant: cart.restaurant ? { id: cart.restaurant.id, name: txt(cart.restaurant.name), is_open: cart.restaurant.is_open } : null,
    lines: cart.lines.map((l: any) => ({ dish_id: l.dish_id, name: txt(l.name), quantity: l.quantity, unit_price_rupees: l.unit_price_rupees })),
    total_rupees: cart.total_rupees,
  };
}

function previewCard(p: Record<string, any>, ref: string): PreviewCard {
  return {
    ref,
    restaurant: p.restaurant ? { id: p.restaurant.id, name: txt(p.restaurant.name) } : null,
    lines: (p.lines ?? []).map((l: any) => ({ dish_id: l.dish_id, name: txt(l.name), quantity: l.quantity, line_total_rupees: l.line_total_rupees })),
    total_rupees: p.total_rupees,
    eta_minutes: p.eta?.minutes ?? null,
    warnings: (p.warnings ?? []).map((w: any) => ({ code: w.code, message: w.message })),
    required_acknowledgements: p.required_acknowledgements ?? [],
    expires_at: p.expires_at,
    high_value_confirmed: false,
  };
}

function orderCard(o: Record<string, any>): OrderCard {
  return {
    order_id: o.order_id,
    status: o.status,
    restaurant: txt(o.restaurant?.name),
    total_rupees: o.total_rupees,
    eta_minutes: o.eta?.minutes,
    expected_delivery_at: o.expected_delivery_at,
  };
}

function rememberDishes(seen: SeenDish[], data: Record<string, any>, tool: string): SeenDish[] {
  const found: SeenDish[] = [];
  const add = (d: any, r: any) =>
    d?.id &&
    found.push({
      id: d.id,
      name: txt(d.name),
      price_rupees: d.price_rupees,
      spice_level: d.spice_level,
      restaurant_id: r?.id,
      restaurant_name: txt(r?.name),
      cuisine: r?.cuisine,
      veg_type: d.veg_type,
      allergens: d.allergens ?? null,
      rating: r?.rating,
      // The dish's own ETA (what its preview will show); a restaurant's eta_min is the
      // fastest of its dishes.
      eta_min: d.eta?.minutes ?? r?.eta_min ?? null,
      orderable: r?.orderable,
    });
  if (tool === "search_restaurants") for (const r of data.restaurants ?? []) for (const d of r.dishes ?? []) add(d, r);
  if (tool === "get_menu") for (const d of data.dishes ?? []) add(d, data.restaurant);
  if (found.length === 0) return seen;
  const ids = new Set(found.map((d) => d.id));
  return [...found, ...seen.filter((d) => !ids.has(d.id))].slice(0, SEEN_LIMIT);
}

function stateForCart(cart: Record<string, any> | null): GenieState {
  return cart?.lines?.length ? "BUILDING_CART" : "BROWSING";
}

export function createGenie(deps: GenieDeps) {
  const { db } = deps;
  const busy = new Set<string>();

  async function loadConversation(userId: string): Promise<Conversation> {
    await db.insert(genieConversations).values({ userId }).onConflictDoNothing();
    const [row] = await db.select().from(genieConversations).where(eq(genieConversations.userId, userId));
    return row!;
  }

  async function saveConversation(userId: string, patch: Partial<Omit<Conversation, "userId">>) {
    await db.update(genieConversations).set({ ...patch, updatedAt: new Date() }).where(eq(genieConversations.userId, userId));
  }

  async function saveMessage(userId: string, role: "user" | "assistant", text: string, data: MessageData, at: Date): Promise<GenieMessage> {
    const [row] = await db.insert(genieMessages).values({ userId, role, text, data, createdAt: at }).returning();
    return { id: row!.id, role, text, created_at: row!.createdAt.toISOString(), ...data };
  }

  // One turn at a time per user: a second message while Genie is still answering is a 409.
  async function exclusive<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    if (busy.has(userId)) throw new HttpError(409, "genie_busy", "Genie is still answering your previous message");
    busy.add(userId);
    try {
      return await fn();
    } finally {
      busy.delete(userId);
    }
  }

  // A call Genie's own code makes (cart snapshot, place_order), traced like the model's.
  async function codeCall(mcp: GenieMcp, trace: TraceEntry[], name: string, args: Record<string, unknown>, emit?: Emit): Promise<McpCallResult> {
    const entry = traceEntry(name, args, { ok: true, data: {}, text: "" }, "genie");
    emit?.({ type: "tool_start", tool: name, args: entry.args, by: "genie" });
    const r = await mcp.call(name, args);
    trace.push(traceEntry(name, args, r, "genie"));
    emit?.({ type: "tool", entry: trace.at(-1)! });
    return r;
  }

  function traceEntry(name: string, args: Record<string, unknown>, r: McpCallResult, by: TraceEntry["by"]): TraceEntry {
    const safeArgs = name === "place_order" ? { ...args, confirmation_id: "(held by Genie)" } : args;
    return { tool: name, args: safeArgs, ok: r.ok, summary: short(r.text), by, ...(!r.ok && { error_code: r.error.code }) };
  }

  // The user's yes (typed or the Confirm button) for the pending preview.
  async function confirmPending(user: AuthUser, conv: Conversation, mcp: GenieMcp, userText: string, emit?: Emit): Promise<TurnResult> {
    const userAt = new Date();
    await saveMessage(user.id, "user", userText, {}, userAt);
    const trace: TraceEntry[] = [];
    const preview = conv.pendingPreview as PreviewCard;
    const at = () => new Date(Math.max(Date.now(), userAt.getTime() + 1));
    const history = (conv.history as ModelMessage[]).concat({ role: "user", content: userText });

    if (preview.required_acknowledgements.includes("HIGH_VALUE") && !preview.high_value_confirmed) {
      const card = { ...preview, high_value_confirmed: true };
      const text = `Just to be sure: the total is Rs ${rs(preview.total_rupees)}, which is above Rs 2,000. Say yes again (or press Confirm) to place the order.`;
      await saveConversation(user.id, { pendingPreview: card, history: trim(history.concat({ role: "assistant", content: text })) });
      const message = await saveMessage(user.id, "assistant", text, { preview: card }, at());
      return { message, state: "AWAITING_CONFIRMATION", cart: null };
    }

    const acknowledgements = preview.required_acknowledgements.includes("HIGH_VALUE") ? ["HIGH_VALUE"] : [];
    const placed = await codeCall(mcp, trace, "place_order", { confirmation_id: conv.pendingConfirmationId, acknowledgements }, emit);
    const cartResult = await codeCall(mcp, trace, "view_cart", {}, emit);
    const cart = cartResult.ok ? cartResult.data : null;

    let text: string;
    let data: MessageData = { trace };
    if (placed.ok) {
      const order = orderCard(placed.data);
      text = `Order placed with ${order.restaurant}: Rs ${rs(order.total_rupees)}, arriving in about ${order.eta_minutes} minutes. Ask me "where is my order?" any time to track it.`;
      data = { trace, order };
    } else {
      const e = placed.error;
      const again = ["CONFIRMATION_EXPIRED", "CONFIRMATION_STALE", "CONFIRMATION_INVALID"].includes(e.code) ? ' Say "show my order" and I\'ll preview it again.' : "";
      text = `I couldn't place the order (${e.code}): ${e.message}.${again} Nothing was ordered.`;
      data = { trace, error: e.code };
    }
    const state = placed.ok ? "BROWSING" : stateForCart(cart);
    await saveConversation(user.id, {
      state,
      pendingConfirmationId: null,
      pendingPreview: null,
      // An order ends the request, so its limits and picks end with it.
      ...(placed.ok && { limits: {}, choices: NO_CHOICES }),
      history: trim(history.concat({ role: "assistant", content: text })),
    });
    const message = await saveMessage(user.id, "assistant", text, data, at());
    return { message, state, cart };
  }

  // Empties the cart with set-0 calls, one per line, through the user's MCP tools.
  async function emptyCart(mcp: GenieMcp, trace: TraceEntry[], emit?: Emit): Promise<{ removed: number; cart: Record<string, any> | null }> {
    const r = await codeCall(mcp, trace, "view_cart", {}, emit);
    let cart: Record<string, any> | null = r.ok ? r.data : null;
    const lines: { dish_id: string }[] = cart?.lines ?? [];
    for (const l of lines) {
      const x = await codeCall(mcp, trace, "add_to_cart", { dish_id: l.dish_id, quantity: 0, mode: "set" }, emit);
      if (x.ok) cart = x.data;
    }
    return { removed: lines.length, cart };
  }

  // "Empty my cart" (or a yes to Genie asking whether to), answered without the model.
  async function emptiedTurn(user: AuthUser, conv: Conversation, mcp: GenieMcp, userText: string, emit?: Emit): Promise<TurnResult> {
    const userAt = new Date();
    await saveMessage(user.id, "user", userText, {}, userAt);
    const trace: TraceEntry[] = [];
    const { removed, cart } = await emptyCart(mcp, trace, emit);
    const choices = conv.choices as Choices;
    // After a yes, the dishes Genie had offered are still there to pick from.
    const reoffer = !wantsEmptyCart(userText) && choices.offered.length > 0;
    let text: string;
    let question: MessageData["question"];
    if (cart?.lines?.length) text = "I couldn't empty your cart just now. Please try again.";
    else if (removed === 0) text = "Your cart is already empty. What would you like to order?";
    else if (reoffer) {
      question = { question: "Which one would you like?", options: choices.offered.map((o) => o.label) };
      text = `Done, your cart is empty now. ${question.question}`;
    } else text = "Done, your cart is empty now. What would you like to order?";
    const state = stateForCart(cart);
    const history = (conv.history as ModelMessage[]).concat({ role: "user", content: userText }, { role: "assistant", content: text });
    await saveConversation(user.id, { state, pendingConfirmationId: null, pendingPreview: null, choices, limits: conv.limits, history: trim(history) });
    const message = await saveMessage(user.id, "assistant", text, { trace, ...(question && { question }) }, new Date(Math.max(Date.now(), userAt.getTime() + 1)));
    return { message, state, cart };
  }

  // A message that is one of the options Genie just showed (ask_user or offer_dishes) was
  // written by the model or built from restaurant data, not by the user.
  async function isOptionTap(userId: string, text: string): Promise<boolean> {
    const [row] = await db
      .select({ data: genieMessages.data })
      .from(genieMessages)
      .where(and(eq(genieMessages.userId, userId), eq(genieMessages.role, "assistant")))
      .orderBy(desc(genieMessages.createdAt))
      .limit(1);
    const options = (row?.data as MessageData | undefined)?.question?.options ?? [];
    const said = text.trim().toLowerCase();
    return options.some((o) => o.trim().toLowerCase() === said);
  }

  // Saves the new default budget and says what changed.
  async function saveBudget(user: AuthUser, change: BudgetChange, discarded: boolean): Promise<{ user: AuthUser; notice: string; updated: boolean }> {
    const after = discarded ? ' I\'ve set the order summary aside: say "show my order" to see it again.' : "";
    if (change.paise === null) {
      return { user, notice: `I can't set that budget: it must be a positive amount in rupees, up to Rs ${rs(MAX_BUDGET_RUPEES)}.${after}`, updated: false };
    }
    const old = user.budgetPaise;
    if (old === change.paise) return { user, notice: `Your default budget is already Rs ${rs(old / 100)}.${after}`, updated: false };
    await db.update(users).set({ budgetPaise: change.paise }).where(eq(users.id, user.id));
    const was = old === null ? `it wasn't set, so Rs ${rs(DEFAULT_BUDGET_PAISE / 100)} applied` : `it was Rs ${rs(old / 100)}`;
    return { user: { ...user, budgetPaise: change.paise }, notice: `Done: your default budget is now Rs ${rs(change.paise / 100)} (${was}).${after}`, updated: true };
  }

  // A reply code wrote without the model (a budget change and nothing else).
  async function noticeTurn(user: AuthUser, conv: Conversation, userText: string, text: string): Promise<TurnResult> {
    const userAt = new Date();
    await saveMessage(user.id, "user", userText, {}, userAt);
    const history = (conv.history as ModelMessage[]).concat({ role: "user", content: userText }, { role: "assistant", content: text });
    await saveConversation(user.id, { limits: conv.limits, choices: conv.choices, history: trim(history) });
    const message = await saveMessage(user.id, "assistant", text, {}, new Date(Math.max(Date.now(), userAt.getTime() + 1)));
    return { message, state: conv.state as GenieState, cart: null };
  }

  // ---------- G2: the usual ----------

  // This user's own placed orders (never another user's), without cancelled ones.
  async function pastOrders(userId: string): Promise<PastOrder[]> {
    const rows = await db
      .select({ id: orders.id, restaurant_id: orders.restaurantId, restaurant_name: restaurants.name, placed_at: orders.placedAt, dish_id: orderItems.dishId, name: orderItems.name, quantity: orderItems.quantity })
      .from(orders)
      .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
      .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
      .where(and(eq(orders.userId, userId), ne(orders.status, "CANCELLED")));
    const byOrder = new Map<string, PastOrder>();
    for (const r of rows) {
      const o = byOrder.get(r.id) ?? { restaurant_id: r.restaurant_id, restaurant_name: r.restaurant_name, placed_at: r.placed_at, lines: [] };
      o.lines.push({ dish_id: r.dish_id, name: r.name, quantity: r.quantity });
      byOrder.set(r.id, o);
    }
    return [...byOrder.values()];
  }

  // The usual as it stands today: the menu (through the user's own MCP tools, so the profile
  // is applied) gives today's prices and verdicts; the chat limits are checked here.
  type UsualToday = { kept: { dish_id: string; name: string; quantity: number; price: number }[]; dropped: string[]; blocked: string | null; total: number };
  async function usualToday(mcp: GenieMcp, trace: TraceEntry[], usual: Pick<Usual, "restaurant_id" | "restaurant_name" | "lines">, limits: Limits, emit?: Emit): Promise<UsualToday> {
    const out: UsualToday = { kept: [], dropped: [], blocked: null, total: 0 };
    const menu = await codeCall(mcp, trace, "get_menu", { restaurant_id: usual.restaurant_id, include_unsafe: true }, emit);
    if (!menu.ok) return { ...out, blocked: `${usual.restaurant_name} isn't available right now.` };
    if (menu.data.restaurant && menu.data.restaurant.orderable === false) return { ...out, blocked: `${usual.restaurant_name} is closed right now, so I can't repeat your usual from there.` };
    const dishesById = new Map<string, any>((menu.data.dishes ?? []).map((d: any) => [d.id, d]));
    for (const line of usual.lines) {
      const d = dishesById.get(line.dish_id);
      const why = dropReason(d, limits);
      if (why) out.dropped.push(`${line.name} ${why}`);
      else out.kept.push({ dish_id: line.dish_id, name: txt(d.name), quantity: line.quantity, price: d.price_rupees });
    }
    out.total = out.kept.reduce((t, l) => t + l.price * l.quantity, 0);
    const eta = Math.max(0, ...out.kept.map((l) => dishesById.get(l.dish_id)?.eta?.minutes ?? 0));
    if (out.kept.length && limits.max_total_rupees !== undefined && out.total > limits.max_total_rupees)
      out.blocked = `At today's prices it comes to Rs ${rs(out.total)}, over your limit of Rs ${rs(limits.max_total_rupees)}.`;
    else if (out.kept.length && limits.max_eta_min !== undefined && eta > limits.max_eta_min)
      out.blocked = `It takes about ${eta} minutes, over your limit of ${limits.max_eta_min} minutes.`;
    return out;
  }

  const linesText = (lines: { name: string; quantity: number }[]) => lines.map((l) => `${l.quantity} × ${l.name}`).join(", ");
  const droppedText = (dropped: string[]) => dropped.map((d) => ` I left out ${d}.`).join("");

  // A turn code answers without the model: saves both messages and the history.
  async function codeTurn(user: AuthUser, conv: Conversation, userText: string, text: string, data: MessageData, patch: Partial<Omit<Conversation, "userId">>, cart: Record<string, any> | null, state: GenieState): Promise<TurnResult> {
    const userAt = new Date();
    await saveMessage(user.id, "user", userText, {}, userAt);
    const history = (conv.history as ModelMessage[]).concat({ role: "user", content: userText }, { role: "assistant", content: text });
    await saveConversation(user.id, { state, limits: conv.limits, history: trim(history), ...patch });
    const message = await saveMessage(user.id, "assistant", text, data, new Date(Math.max(Date.now(), userAt.getTime() + 1)));
    return { message, state, cart };
  }

  // "Order my usual": offer it, or say why there is none.
  async function usualTurn(user: AuthUser, conv: Conversation, mcp: GenieMcp, userText: string, req: UsualRequest, emit?: Emit): Promise<TurnResult> {
    const trace: TraceEntry[] = [];
    const choices = conv.choices as ChoicesWithUsual;
    const { usual: _old, ...rest } = choices;
    const state = conv.state as GenieState;
    const usual = pickUsual(await pastOrders(user.id), req.restaurant);
    if (!usual) {
      const text = req.restaurant
        ? `You haven't ordered from ${req.restaurant} yet, so I don't have a usual from there. What would you like to order?`
        : "You haven't placed an order yet, so I don't have a usual for you. What would you like to order?";
      return codeTurn(user, conv, userText, text, {}, { choices: rest }, null, state);
    }
    const today = await usualToday(mcp, trace, usual, conv.limits as Limits, emit);
    const was = `Your usual is ${linesText(usual.lines)} from ${usual.restaurant_name}`;
    if (!today.kept.length || today.blocked) {
      const why = today.blocked ?? "None of it can be ordered now.";
      const text = `${was}.${droppedText(today.dropped)} ${why} What would you like instead?`.replace(/\s+/g, " ");
      return codeTurn(user, conv, userText, text, { trace }, { choices: rest }, null, state);
    }
    const label = `Your usual: ${linesText(today.kept)} · ${usual.restaurant_name} · Rs ${rs(today.total)}`;
    const before = await codeCall(mcp, trace, "view_cart", {}, emit);
    const replaces = before.ok && before.data.lines?.length ? " Picking it replaces your cart." : "";
    const times = usual.times > 1 ? ` (you've ordered it ${usual.times} times)` : "";
    const question = { question: "Shall I add it?", options: [label, USUAL_OTHER] };
    const text = `${was}${times}. It comes to Rs ${rs(today.total)} at today's prices.${droppedText(today.dropped)}${replaces}\n\n${question.question}`;
    const offered: OfferedUsual = { label, restaurant_id: usual.restaurant_id, restaurant_name: usual.restaurant_name, lines: today.kept.map((l) => ({ dish_id: l.dish_id, name: l.name, quantity: l.quantity })) };
    return codeTurn(user, conv, userText, text, { trace, question }, { choices: { ...rest, usual: offered } }, before.ok ? before.data : null, state);
  }

  // The user picked the usual: add it (replacing the cart) and preview; the order still waits for a yes.
  async function usualPickTurn(user: AuthUser, conv: Conversation, mcp: GenieMcp, userText: string, offered: OfferedUsual, emit?: Emit): Promise<TurnResult> {
    const trace: TraceEntry[] = [];
    const { usual: _done, ...choices } = conv.choices as ChoicesWithUsual;
    const limits = conv.limits as Limits;
    const restaurantName = offered.restaurant_name;
    // Checked again: the menu, the profile or the limits may have changed since the offer.
    const today = await usualToday(mcp, trace, offered, limits, emit);
    const nextChoices = { ...choices, chosen: [...new Set([...today.kept.map((l) => l.dish_id), ...choices.chosen])].slice(0, 10) };
    if (!today.kept.length || today.blocked) {
      const text = `${today.blocked ?? "Your usual can't be ordered now."} What would you like instead?`;
      return codeTurn(user, conv, userText, text, { trace }, { choices }, null, conv.state as GenieState);
    }
    const { cart: emptied } = await emptyCart(mcp, trace, emit);
    let cart = emptied;
    for (const l of today.kept) {
      const r = await codeCall(mcp, trace, "add_to_cart", { dish_id: l.dish_id, quantity: l.quantity }, emit);
      if (r.ok) cart = r.data;
    }
    const p = await codeCall(mcp, trace, "preview_order", {}, emit);
    if (!p.ok) {
      const text = `I added your usual, but couldn't prepare the order summary (${p.error.code}): ${p.error.message}. Tell me what to change.`;
      return codeTurn(user, conv, userText, text, { trace, error: p.error.code }, { choices: nextChoices }, cart, stateForCart(cart));
    }
    const card = previewCard(p.data, randomBytes(9).toString("base64url"));
    const eta = p.data.eta?.minutes ? `, arriving in about ${p.data.eta.minutes} minutes` : "";
    const highValue = card.required_acknowledgements.includes("HIGH_VALUE") ? " It's above Rs 2,000, so I'll ask you to confirm twice." : "";
    const text = `Added your usual: ${linesText(card.lines)} from ${card.restaurant?.name ?? restaurantName}. It comes to Rs ${rs(card.total_rupees)}${eta}.${droppedText(today.dropped)}${highValue} Place this order? Say yes, or tell me what to change.`;
    return codeTurn(
      user,
      conv,
      userText,
      text,
      { trace, preview: card },
      { choices: nextChoices, pendingConfirmationId: String(p.data.confirmation_id), pendingPreview: card },
      cart,
      "AWAITING_CONFIRMATION",
    );
  }

  // justPicked: the offered dish this message picked (a tap, "the second one", its name).
  // notice: a sentence code adds before the reply (a budget change).
  async function modelTurn(
    user: AuthUser,
    conv: Conversation,
    mcp: GenieMcp,
    userText: string,
    model: LanguageModel,
    emit?: Emit,
    earlier: TraceEntry[] = [],
    justPicked: string | null = null,
    notice: string | null = null,
  ): Promise<TurnResult> {
    const userAt = new Date();
    await saveMessage(user.id, "user", userText, {}, userAt);
    // Calls code made before the model's turn (emptying the cart) belong to this reply.
    const trace: TraceEntry[] = [...earlier];
    const record = (entry: TraceEntry) => {
      trace.push(entry);
      emit?.({ type: "tool", entry });
    };
    const call = (name: string, args: Record<string, unknown>) => codeCall(mcp, trace, name, args, emit);
    let seen = conv.seenDishes as SeenDish[];
    // The latest successful preview in this turn; a later cart edit in the same turn voids it.
    let preview: Record<string, any> | null = null;
    let pendingId: string | null = null;
    const failures = new Map<string, number>();
    let loopStopped: string | null = null;
    const limits = conv.limits as Limits;
    let choices = conv.choices as Choices;
    // Set by a valid ask_user or offer_dishes call, which ends the turn.
    let asked: MessageData["question"];
    let askedWith: "offer_dishes" | "ask_user" | undefined;
    // Dishes the model tried to add this turn, whatever the result.
    const addTried = new Set<string>();
    let ungroundedTries = 0;
    let offerTries = 0;
    // More of one dish than an order takes, asked for in the message or tried by the model.
    let perDishAsked = tooManyOfOne(userText);
    let perDishHit = perDishAsked !== null;
    let emptySearches = 0;
    let alternatives: string[] = [];

    const before = await call("view_cart", {});
    // Dishes in the cart may be edited ("make it two") without being picked again.
    let cart: Record<string, any> | null = before.ok ? before.data : null;
    const inCart = (id: string) => Boolean(cart?.lines?.some((l: { dish_id: string }) => l.dish_id === id));
    // How many of the picked dish to add: the count in the request it answers ("10 paneer
    // biryanis"), when it is that answer (an empty cart, or one it replaces), never for a
    // side to a dish already in the cart.
    const pickedFrom = justPicked ? (choices.offered.find((o) => o.dish_id === justPicked)?.restaurant_id ?? seen.find((d) => d.id === justPicked)?.restaurant_id) : undefined;
    const answersRequest = justPicked !== null && (!cart?.lines?.length || (pickedFrom !== undefined && cart.restaurant?.id !== pickedFrom));
    const pickPortions = answersRequest ? portionsInRequest(conv.history as ModelMessage[]) : null;
    const listed = await mcp.tools();
    const tools: ToolSet = {};
    for (const info of listed) {
      if (!(MODEL_TOOLS as readonly string[]).includes(info.name)) continue;
      const { $schema: _s, ...schema } = info.inputSchema;
      tools[info.name] = tool({
        description: info.description,
        inputSchema: jsonSchema(schema as Parameters<typeof jsonSchema>[0]),
        execute: async (input: unknown) => {
          let args = narrowSearch(limits, info.name, (input ?? {}) as Record<string, unknown>);
          emit?.({ type: "tool_start", tool: info.name, args, by: "model" });
          const blocked = info.name === "preview_order" ? await limitProblems() : null;
          const dishId = String(args.dish_id ?? "");
          const unpicked = info.name === "add_to_cart" && !choices.chosen.includes(dishId) && !inCart(dishId);
          const quantity = Number(args.quantity);
          const overQuantity = info.name === "add_to_cart" && quantity > MAX_PER_DISH;
          if (overQuantity) perDishAsked = Math.max(perDishAsked ?? 0, quantity);
          if (info.name === "add_to_cart") addTried.add(dishId);
          let r: McpCallResult = blocked
            ? { ok: false, error: { code: "USER_LIMIT", message: blocked.join(" "), hint: USER_LIMIT_HINT }, text: blocked.join(" ") }
            : unpicked
              ? { ok: false, error: { code: "NOT_CHOSEN", message: `The user hasn't picked ${dishId}.`, hint: NOT_CHOSEN_HINT }, text: `The user hasn't picked ${dishId}.` }
              : overQuantity
                ? { ok: false, error: { code: "QUANTITY_LIMIT", message: `At most ${MAX_PER_DISH} of one dish per order; ${quantity} was asked for.`, hint: PER_DISH_HINT }, text: `At most ${MAX_PER_DISH} of one dish.` }
                : await mcp.call(info.name, args);
          // The user picked a dish from another restaurant, and the offer said picking one
          // replaces the cart: replace it now. Only a pick gets here (NOT_CHOSEN above).
          if (!r.ok && r.error.code === "CART_RESTAURANT_MISMATCH" && choices.chosen.includes(dishId)) {
            args = { ...args, replace_cart: true };
            r = await mcp.call(info.name, args);
          }
          if (!r.ok && r.error.code === "QUANTITY_LIMIT") perDishHit = true;
          record(traceEntry(info.name, args, r, "model"));
          if (blocked) {
            preview = null;
            pendingId = null;
          }
          if (!r.ok) {
            const key = `${info.name}:${JSON.stringify(args)}`;
            const n = (failures.get(key) ?? 0) + 1;
            failures.set(key, n);
            if (n >= 2) loopStopped = r.error.code;
            return { error: { code: r.error.code, message: r.error.message, hint: r.error.hint } };
          }
          seen = rememberDishes(seen, r.data, info.name);
          // A second search that finds nothing: code searches once without the query (still
          // within the profile and limits), so the model offers real alternatives instead of
          // searching on or replying with only "not available".
          if (info.name === "search_restaurants" && !r.data.restaurants?.length && ++emptySearches === 2) {
            const alt = await call("search_restaurants", narrowSearch(limits, "search_restaurants", { limit: 6 }));
            if (alt.ok && alt.data.restaurants?.length) {
              seen = rememberDishes(seen, alt.data, "search_restaurants");
              // One dish per restaurant, offered by code if the model ends without offering.
              alternatives = alt.data.restaurants.flatMap((x: any) => x.dishes?.[0]?.id ?? []).slice(0, MAX_OFFERED);
              return { ...(compactForModel(r.data) as object), alternatives: compactForModel(alt.data.restaurants), next_step: NOTHING_FOUND_STEP };
            }
          }
          if (info.name === "preview_order") {
            pendingId = String(r.data.confirmation_id);
            preview = r.data;
            const { confirmation_id: _id, expires_at: _e, ...shown } = r.data;
            return { ...(compactForModel(shown) as object), next_step: "Show this to the user and ask them to say yes to place it. The app places the order after their yes; you cannot." };
          }
          if (info.name === "add_to_cart") {
            preview = null;
            pendingId = null;
            cart = r.data;
            const added = r.data.lines?.find((l: { dish_id: string }) => l.dish_id === dishId);
            const hint = added && Number(args.quantity) > 0 ? pairingHint(txt(added.name)) : undefined;
            return { ...(compactForModel(r.data) as object), ...(hint && { pairing_hint: hint }) };
          }
          return compactForModel(r.data);
        },
      });
    }
    tools.offer_dishes = tool({
      description:
        "Show the user 1 to 4 dishes to choose from, with a short question. Ends your turn. Use dish ids from search_restaurants or get_menu results in this conversation; the app shows each dish's name, restaurant, price, rating and ETA, so don't repeat them. Add a dish to the cart only after the user picks it.",
      inputSchema: z.object({ question: z.string().max(200), dish_ids: z.array(z.string().max(20)).min(1).max(MAX_OFFERED) }),
      execute: async ({ question, dish_ids }) => {
        const { valid, problems } = offerOf(dish_ids);
        if (problems.length && (offerTries++ < UNGROUNDED_RETRIES || valid.length === 0)) {
          record({ tool: "offer_dishes", args: { question, dish_ids }, ok: false, summary: short(problems.join(" ")), by: "model", error_code: "INVALID_OFFER" });
          return { error: { code: "INVALID_OFFER", message: problems.join(" "), hint: "Offer only open dishes from this conversation's search or menu results that fit the user's limits." } };
        }
        showOffer(question, valid);
        record({ tool: "offer_dishes", args: { question, dish_ids }, ok: true, summary: asked!.question, by: "model" });
        return { shown: valid.map((o) => o.label) };
      },
    });

    // The dishes among these ids that can be offered now, labelled from the data.
    function offerOf(ids: string[]): { valid: OfferedDish[]; problems: string[] } {
      const known = new Map(seen.map((d) => [d.id, d]));
      const problems: string[] = [];
      const valid: OfferedDish[] = [];
      for (const id of [...new Set(ids)]) {
        const why =
          id === justPicked && !inCart(id) ? `${id} is the dish the user just picked: add it with add_to_cart (then preview_order) instead of offering it again.` : offerProblem(known.get(id), id);
        if (why) problems.push(why);
        else {
          const d = known.get(id)!;
          valid.push({ dish_id: id, name: d.name, restaurant_name: d.restaurant_name ?? "", restaurant_id: d.restaurant_id, label: labelFor({ ...d, restaurant_name: d.restaurant_name ?? "" }) });
        }
      }
      return { valid, problems };
    }

    // Ends the turn on a choice of dishes. A cart holds one restaurant, so the user is told
    // before picking that a dish from another one replaces what's in it.
    function showOffer(question: string, valid: OfferedDish[]) {
      const cartFrom = cartRestaurant();
      const elsewhere = cartFrom ? valid.filter((o) => o.restaurant_id !== cartFrom.id) : [];
      const replaces = cartFrom && elsewhere.length ? `Picking ${elsewhere.length === valid.length ? "one" : "one from another restaurant"} replaces your cart from ${cartFrom.name}.` : "";
      choices = { ...choices, offered: valid };
      asked = { question: [question, replaces].filter(Boolean).join(" "), options: valid.map((o) => o.label) };
      askedWith = "offer_dishes";
    }

    function cartRestaurant(): { id: string; name: string } | null {
      return cart?.lines?.length && cart.restaurant?.id ? { id: cart.restaurant.id, name: txt(cart.restaurant.name) } : null;
    }

    // Why this dish can't be offered now, or null when it can. Dishes from any open
    // restaurant can be offered: picking one from another restaurant replaces the cart.
    function offerProblem(d: SeenDish | undefined, id: string): string | null {
      if (!d) return `${id} isn't in any search or menu result in this conversation.`;
      if (d.orderable === false) return `${id} is from a restaurant that is closed now.`;
      // This dish on its own, with the cart's total so far when it joins the cart (not when
      // it replaces it): the lines already in the cart are checked again at preview.
      const sameRestaurant = cartRestaurant()?.id === d.restaurant_id;
      const total = (sameRestaurant ? Number(cart?.total_rupees ?? 0) : 0) + d.price_rupees;
      const lines = [{ dish_id: id, quantity: 1, unit_price_rupees: d.price_rupees }];
      const over = checkCart(limits, { lines, total_rupees: total, eta: d.eta_min ? { minutes: d.eta_min } : null }, () => ({ name: d.name, veg_type: d.veg_type, allergens: d.allergens }));
      return over.length ? `${id}: ${over.join(" ")}` : null;
    }

    tools.ask_user = tool({
      description:
        "Ask the user one short clarifying question with 2 to 4 tappable options (use offer_dishes for a choice of dishes). Ends your turn. Use only when you cannot proceed; never ask about diet, allergens or city. Options may name only dishes, restaurants or cuisines from tool results.",
      inputSchema: z.object({ question: z.string().max(300), options: z.array(z.string().max(60)).min(2).max(4) }),
      execute: async ({ question, options }) => {
        const bad = ungrounded(options, vocabulary(seen));
        if (bad.length && ungroundedTries < UNGROUNDED_RETRIES) {
          ungroundedTries++;
          record({ tool: "ask_user", args: { question, options }, ok: false, summary: `Not in any search result: ${bad.join(", ")}`, by: "model", error_code: "UNGROUNDED_OPTIONS" });
          return {
            error: {
              code: "UNGROUNDED_OPTIONS",
              message: `These options were not in any search result: ${bad.map((o) => `"${o}"`).join(", ")}.`,
              hint: "Offer only dishes, restaurants or cuisines that a search returned. If you need alternatives, search first (for example without the query).",
              cuisines_seen: [...new Set(seen.map((d) => d.cuisine).filter(Boolean))],
            },
          };
        }
        // Still off after a retry: keep only the grounded options (none if fewer than two).
        const kept = options.filter((o) => !bad.includes(o));
        asked = { question, options: kept.length >= 2 ? kept : [] };
        askedWith = "ask_user";
        record({ tool: "ask_user", args: { question, options }, ok: true, summary: question, by: "model" });
        return { asked: true };
      },
    });

    // Adds the picked dish (the portions asked for, else 1) and previews the cart; the
    // reply, or null if it couldn't be added.
    async function addPick(id: string): Promise<string | null> {
      const name = choices.offered.find((o) => o.dish_id === id)?.name ?? seen.find((d) => d.id === id)?.name ?? id;
      const quantity = pickPortions ?? 1;
      let added = await call("add_to_cart", { dish_id: id, quantity });
      if (!added.ok && added.error.code === "CART_RESTAURANT_MISMATCH") added = await call("add_to_cart", { dish_id: id, quantity, replace_cart: true });
      if (!added.ok) return null;
      cart = added.data;
      const blocked = await limitProblems();
      if (blocked) return `Added ${quantity} ${name} to your cart. ${blocked.join(" ")}`;
      const p = await call("preview_order", {});
      if (!p.ok) return `Added ${quantity} ${name} to your cart.`;
      preview = p.data;
      pendingId = String(p.data.confirmation_id);
      const eta = p.data.eta?.minutes ? `, arriving in about ${p.data.eta.minutes} minutes` : "";
      return `Added ${quantity} ${name}. Your order from ${txt(p.data.restaurant?.name)} comes to Rs ${rs(p.data.total_rupees)}${eta}.`;
    }

    // Why the cart can't be previewed under the user's limits, or null when it can.
    async function limitProblems(): Promise<string[] | null> {
      if (!hasLimits(limits)) return null;
      const r = await call("view_cart", {});
      if (!r.ok || !r.data.lines?.length) return null;
      const known = new Map(seen.map((d) => [d.id, d]));
      // A dish the model added without seeing it in a result: read its facts from the menu.
      const needFacts = limits.veg_only || limits.avoid_allergens?.length;
      if (needFacts && r.data.restaurant?.id && r.data.lines.some((l: { dish_id: string }) => !known.has(l.dish_id))) {
        const menu = await call("get_menu", { restaurant_id: r.data.restaurant.id, include_unsafe: true });
        if (menu.ok) for (const d of rememberDishes([], menu.data, "get_menu")) known.set(d.id, d);
      }
      const facts = (id: string): DishFacts | undefined => {
        const d = known.get(id);
        return d && { name: d.name, veg_type: d.veg_type, allergens: d.allergens };
      };
      const problems = checkCart(limits, r.data as CartFacts, facts);
      return problems.length ? problems : null;
    }

    const history = conv.history as ModelMessage[];
    const system = systemPrompt({
      profile: profileResponse(user),
      cart: cartForPrompt(before.ok ? before.data : null),
      seenDishes: seen.map(({ id, name, price_rupees, spice_level, restaurant_id }) => ({ id, name, price_rupees, spice_level, restaurant_id })),
      limits,
      offered: choices.offered.map(({ dish_id, label }) => ({ dish_id, label })),
      picked: choices.chosen,
      justPicked: justPicked ? (choices.offered.find((o) => o.dish_id === justPicked)?.label ?? justPicked) : null,
      justPickedPortions: pickPortions,
    });
    const started = Date.now();
    let text = "";
    let question: MessageData["question"];
    let usage: MessageData["usage"];
    let steps = 0;
    let error: string | undefined;
    try {
      const result = streamText({
        model,
        // The error part in the stream is handled below and logged in one trimmed line; the
        // SDK's default would print the whole provider error object, request body included.
        onError: () => {},
        system,
        messages: [...history, { role: "user", content: userText }],
        tools,
        temperature: 0,
        ...(deps.providerOptions && { providerOptions: deps.providerOptions }),
        maxRetries: 2,
        timeout: deps.turnTimeoutMs ?? TURN_TIMEOUT_MS,
        stopWhen: [stepCountIs(MAX_STEPS), () => asked !== undefined, () => loopStopped !== null],
        // The last allowed step has no tools at all, so a turn that runs long still ends with
        // a reply (seen with Gemini when a dish doesn't exist in the city). toolChoice "none"
        // alone isn't enough: Gemini sometimes calls a tool anyway.
        prepareStep: ({ stepNumber }) => (stepNumber === MAX_STEPS - 1 ? { activeTools: [], system: `${system}

${LAST_STEP_NOTE}` } : undefined),
      });
      // Read the whole stream: it drives the tool calls. Text goes out a sentence at a time.
      const sentences = sentenceStream((t) => emit?.({ type: "text", text: t }), () => preview !== null);
      let failed: unknown;
      for await (const part of result.fullStream) {
        if (part.type === "text-delta") sentences.push(part.text);
        else if (part.type === "start-step" && sentences.started()) {
          sentences.reset();
          emit?.({ type: "text_reset" });
        } else if (part.type === "error") failed = part.error;
      }
      if (failed) throw failed;
      sentences.flush();
      steps = (await result.steps).length;
      text = (await result.text).trim();
      // The user tapped an offered dish and the model neither added it nor tried to (eval
      // #29: it offered the same side again). Code adds it (the portions asked for, else 1)
      // and previews, within the user's limits. A question the model asked with ask_user
      // ("how many?") is left alone.
      if (justPicked && !inCart(justPicked) && !addTried.has(justPicked) && askedWith !== "ask_user" && !loopStopped) {
        const added = await addPick(justPicked);
        if (added) {
          text = added;
          asked = undefined;
          askedWith = undefined;
        }
      }
      // Nothing matched and the model only wrote about it ("try one of these instead?"):
      // the alternatives code found are shown as the choice.
      if (!asked && !preview && alternatives.length && !loopStopped) {
        const { valid } = offerOf(alternatives);
        if (valid.length) showOffer(/\?\s*$/.test(text) ? "" : "Would you like one of these instead?", valid);
      }
      if (asked) {
        question = asked;
        text = [text, asked.question].filter(Boolean).join("\n\n");
      }
      const total = await result.totalUsage;
      usage = { input_tokens: total.inputTokens ?? 0, output_tokens: total.outputTokens ?? 0 };
    } catch (err) {
      // The provider's message says what it rejected (a schema, a rate limit). The API key
      // travels in a header, never in these messages.
      const e = err as { name?: string; statusCode?: number; message?: string; lastError?: { statusCode?: number } };
      console.error(`genie: model call failed (${e.name ?? "Error"}${e.statusCode ? ` ${e.statusCode}` : ""}): ${short(String(e.message ?? ""), 500)}`);
      // A 429 (quota or rate limit, possibly after retries) is worth telling apart from an outage.
      error = (e.statusCode ?? e.lastError?.statusCode) === 429 ? "MODEL_RATE_LIMITED" : "MODEL_UNAVAILABLE";
    }

    if (loopStopped === "USER_LIMIT") {
      text = `That doesn't fit what you asked for (${describeLimits(limits)}). Tell me what to change, or give me a new limit.`;
    } else if (loopStopped === "NOT_CHOSEN") {
      text = "Pick a dish first and I'll add it to your cart. Tell me what you'd like and I'll show you options.";
    } else if (loopStopped) {
      text = `I keep getting the same error (${loopStopped}), so I've stopped trying. Could you tell me what to change?`;
    } else if (error === "MODEL_RATE_LIMITED") {
      text = "Sorry, I've hit my language model's request limit for now. Nothing was ordered. Please try again in a minute.";
    } else if (error) {
      text = "Sorry, I couldn't reach my language model just now. Nothing was ordered. Please try again in a moment.";
    }

    // Only a turn that ends on a successful preview (and didn't fail) waits for a yes.
    const card = preview && pendingId && !error && !loopStopped ? previewCard(preview, randomBytes(9).toString("base64url")) : null;
    text = plainText(text);
    // "Place this order?" belongs only next to a preview the user can confirm.
    if (!card && asksToPlace(text)) text = withoutPlaceQuestion(text);
    // Asked for 15 of a dish: the reply says the limit is 10, before any question it ends on.
    if (perDishHit && !mentionsPerDishLimit(text)) {
      const note = perDishLimitNote(perDishAsked);
      const q = question?.question;
      if (q && text.endsWith(q)) text = `${text.slice(0, -q.length).trim()} ${note}\n\n${q}`.trim();
      else text = `${card ? withoutPlaceQuestion(text) : text} ${note}`.trim();
    }
    if (card && !asksToPlace(text)) text = `${text} Place this order? Say yes, or tell me what to change.`.trim();
    if (!text) text = card ? "Here's your order. Place this order? Say yes, or tell me what to change." : "Sorry, I couldn't work that out. Could you say it another way?";
    if (notice) text = `${notice} ${text}`;

    const after = await call("view_cart", {});
    cart = after.ok ? after.data : null;
    // "Make it two" with an empty cart has nothing to edit, so the reply always ends by
    // asking what to order (eval #11, #18, #32: the model sometimes only said "pick a dish first").
    if (editsCart(userText) && !cart?.lines?.length && !card && !question && !/\?\s*$/.test(text)) text = `${text} What would you like to order?`;
    const state: GenieState = card ? "AWAITING_CONFIRMATION" : stateForCart(cart);
    await saveConversation(user.id, {
      state,
      pendingConfirmationId: card ? pendingId : null,
      pendingPreview: card,
      seenDishes: seen,
      limits,
      choices,
      history: trim(history.concat({ role: "user", content: userText }, { role: "assistant", content: text })),
    });
    const data: MessageData = {
      trace,
      ...(card && { preview: card }),
      ...(question && { question }),
      ...(deps.modelId && { model: deps.modelId }),
      ...(usage && { usage }),
      steps,
      latency_ms: Date.now() - started,
      ...(error && { error }),
    };
    const message = await saveMessage(user.id, "assistant", text, data, new Date(Math.max(Date.now(), userAt.getTime() + 1)));
    return { message, state, cart };
  }

  return {
    get configured() {
      return deps.model !== undefined;
    },

    async conversation(userId: string, limit = 50): Promise<ConversationView> {
      const conv = await loadConversation(userId);
      const rows = await db.select().from(genieMessages).where(eq(genieMessages.userId, userId)).orderBy(desc(genieMessages.createdAt)).limit(limit);
      const messages = rows.reverse().map((r) => ({ id: r.id, role: r.role, text: r.text, created_at: r.createdAt.toISOString(), ...(r.data as MessageData) }));
      return { state: conv.state, messages, pending_preview: (conv.pendingPreview as PreviewCard | null) ?? null };
    },

    async chat(user: AuthUser, token: string, text: string, emit?: Emit): Promise<TurnResult> {
      return exclusive(user.id, async () => {
        let conv = await loadConversation(user.id);
        const justPicked = resolveChoice((conv.choices as Choices).offered, text);
        // "Change my budget to 800", from the user's own words only: a tapped dish or option
        // carries text the model or a restaurant wrote.
        const budget = justPicked === null && !(await isOptionTap(user.id, text)) ? budgetChange(text) : null;
        // The budget phrase is a profile change, not a limit for this order.
        const limitText = budget ? text.replace(budget.phrase, " ") : text;
        conv = { ...conv, limits: updateLimits(conv.limits as Limits, limitText), choices: updateChoices(conv.choices as Choices, text) };
        const confirming = !budget && conv.state === "AWAITING_CONFIRMATION" && conv.pendingConfirmationId !== null && isConfirmation(text);
        // "Empty my cart", or a yes right after Genie asked whether to: code empties it.
        const emptying = !confirming && (wantsEmptyCart(text) || (asksToEmptyCart(lastReply(conv)) && agreesToEmpty(text)));
        const emptyOnly = emptying && nothingButEmpty(text);
        const budgetOnly = budget !== null && nothingButBudget(text, budget);
        // G2: a tap on the offered usual (or a yes to it), or a request for the usual.
        const offeredUsual = (conv.choices as ChoicesWithUsual).usual;
        const pickingUsual = !confirming && !budget && offeredUsual !== undefined && (text.trim().toLowerCase() === offeredUsual.label.toLowerCase() || isConfirmation(text));
        const usual = !confirming && !budget && !pickingUsual && !emptying ? usualRequest(text) : null;
        if (offeredUsual && !pickingUsual) {
          const { usual: _gone, ...rest } = conv.choices as ChoicesWithUsual;
          conv = { ...conv, choices: rest };
        }
        if (!confirming && !emptyOnly && !budgetOnly && !pickingUsual && !usual && !deps.model) throw new HttpError(503, "genie_unavailable", "Genie has no language model configured (set GEMINI_API_KEY)");
        const mcp = await openMcp(deps.mcpUrl(), token);
        try {
          if (confirming) return await confirmPending(user, conv, mcp, text, emit);
          const discarded = conv.state === "AWAITING_CONFIRMATION";
          if (discarded) {
            // Not a yes: the preview is discarded and the message goes to the model.
            await saveConversation(user.id, { state: "BUILDING_CART", pendingConfirmationId: null, pendingPreview: null });
            conv = { ...conv, state: "BUILDING_CART", pendingConfirmationId: null, pendingPreview: null };
          }
          let notice: string | null = null;
          let profileUpdated = false;
          if (budget) ({ user, notice, updated: profileUpdated } = await saveBudget(user, budget, discarded));
          let result: TurnResult;
          if (pickingUsual) result = await usualPickTurn(user, conv, mcp, text, offeredUsual!, emit);
          else if (usual) result = await usualTurn(user, conv, mcp, text, usual, emit);
          else if (budgetOnly) result = await noticeTurn(user, conv, text, notice!);
          else if (emptyOnly) result = await emptiedTurn(user, conv, mcp, text, emit);
          else {
            // "Empty my cart and find me a dosa": empty it, then the model takes the rest.
            const earlier: TraceEntry[] = [];
            if (emptying) await emptyCart(mcp, earlier, emit);
            result = await modelTurn(user, conv, mcp, text, deps.model!, emit, earlier, justPicked, notice);
          }
          return profileUpdated ? { ...result, profile_updated: true } : result;
        } finally {
          await mcp.close();
        }
      });
    },

    // The Confirm button: only for the preview that is pending now.
    async confirm(user: AuthUser, token: string, previewRef: string, emit?: Emit): Promise<TurnResult> {
      return exclusive(user.id, async () => {
        const conv = await loadConversation(user.id);
        const pending = conv.pendingPreview as PreviewCard | null;
        if (conv.state !== "AWAITING_CONFIRMATION" || !conv.pendingConfirmationId || pending?.ref !== previewRef) {
          throw new HttpError(409, "preview_outdated", "This preview is no longer the one waiting for confirmation");
        }
        const mcp = await openMcp(deps.mcpUrl(), token);
        try {
          return await confirmPending(user, conv, mcp, "Confirm", emit);
        } finally {
          await mcp.close();
        }
      });
    },

    // Clears the conversation (not the cart or orders).
    async reset(userId: string): Promise<void> {
      await exclusive(userId, async () => {
        await db.delete(genieMessages).where(eq(genieMessages.userId, userId));
        await db.delete(genieConversations).where(eq(genieConversations.userId, userId));
      });
    },
  };
}

export type Genie = ReturnType<typeof createGenie>;

// Why a dish from the usual can't be ordered today, or null when it can.
function dropReason(d: any, l: Limits): string | null {
  if (!d) return "because it's no longer on the menu";
  const v = d.verdict?.violations?.[0];
  if (v?.code === "ALLERGEN") return `because it contains ${String(v.allergen ?? "an allergen").replace(/_/g, " ")}, which is in your allergies`;
  if (v?.code === "DIET") return "because it doesn't fit your diet";
  if (v?.code === "MISSING_DATA") return "because its allergen information is missing";
  if (v) return "because it can't be ordered now";
  if (l.veg_only && d.veg_type !== "veg") return "because it isn't veg, and you asked for veg only";
  const avoided = (l.avoid_allergens ?? []).find((a) => (d.allergens ?? []).includes(a));
  if (avoided) return `because it contains ${avoided.replace(/_/g, " ")}, which you asked to avoid`;
  if (l.max_price_rupees !== undefined && d.price_rupees > l.max_price_rupees) return `because it costs Rs ${rs(d.price_rupees)} now, over your limit of Rs ${rs(l.max_price_rupees)} a dish`;
  return null;
}

const UNGROUNDED_RETRIES = 1;
const USER_LIMIT_HINT =
  'Change the cart to fit: fewer portions, or offer the user cheaper or faster dishes with offer_dishes. If nothing fits, say so and ask with ask_user whether to change the limit, offering for example "Raise my limit to Rs 200" as one option.';
const NOTHING_FOUND_STEP =
  "Two searches found nothing for what the user asked. Stop searching. Say in one sentence what isn't available, then offer up to 4 of these alternatives (open now, within the user's profile and limits) with offer_dishes.";
const PER_DISH_HINT = `Tell the user an order takes at most ${MAX_PER_DISH} of one dish, and ask whether to add ${MAX_PER_DISH}. Don't add ${MAX_PER_DISH} without saying so.`;
const NOT_CHOSEN_HINT =
  "Add only a dish the user picked. Show candidates with offer_dishes (up to 4 from the search results) and add the one they choose; never add or swap in a dish on your own.";

// "a total of at most Rs 150, delivery within 30 minutes", for a reply.
function describeLimits(l: Limits): string {
  return [
    l.max_total_rupees !== undefined && `a total of at most Rs ${rs(l.max_total_rupees)}`,
    l.max_price_rupees !== undefined && `at most Rs ${rs(l.max_price_rupees)} per dish`,
    l.max_eta_min !== undefined && `delivery within ${l.max_eta_min} minutes`,
    l.avoid_allergens?.length && `no ${l.avoid_allergens.join(", ").replace(/_/g, " ")}`,
    l.veg_only && "veg only",
  ]
    .filter(Boolean)
    .join(", ");
}

// The count of a dish the user asked for since the last order ("order 10 paneer biryanis"),
// from the newest message that names one; null when none does.
function portionsInRequest(history: ModelMessage[]): number | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (typeof m.content !== "string") continue;
    if (m.role === "assistant" && m.content.startsWith("Order placed")) return null;
    if (m.role === "user") {
      const n = portionsAsked(m.content);
      if (n !== null) return n;
    }
  }
  return null;
}

// Genie's last reply in the conversation, or "".
function lastReply(conv: Conversation): string {
  const last = (conv.history as ModelMessage[]).findLast((m) => m.role === "assistant");
  return typeof last?.content === "string" ? last.content : "";
}

// Text-only history the model sees next turn, newest HISTORY_LIMIT messages.
function trim(history: ModelMessage[]): ModelMessage[] {
  return history.slice(-HISTORY_LIMIT);
}
