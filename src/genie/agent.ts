import { randomBytes } from "node:crypto";
import { generateText, hasToolCall, jsonSchema, stepCountIs, tool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AuthUser } from "../auth/tokens";
import type { Db } from "../db/client";
import { genieConversations, genieMessages } from "../db/schema";
import { HttpError } from "../http/errors";
import { profileResponse } from "../profile";
import { isConfirmation } from "./matcher";
import { openMcp, type GenieMcp, type McpCallResult } from "./mcp";
import { systemPrompt } from "./prompt";

// Genie: one turn per user message (PLAN "Genie agent design", without streaming).
//
// The model may search, read menus, edit the cart, preview, track and cancel, all through
// the MCP tools with the user's token. It never sees place_order or a confirmation id.
// When a turn ends with a successful preview, the id is stored here and the state becomes
// AWAITING_CONFIRMATION. The next message is checked by the deterministic matcher: a yes
// (or the Confirm button with the current preview's ref) makes this code call place_order.
// Anything else discards the preview and goes back to the model. HIGH_VALUE needs a second
// yes before the acknowledgement is passed.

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
export type TurnResult = { message: GenieMessage; state: GenieState; cart: Record<string, any> | null };
export type ConversationView = { state: GenieState; messages: GenieMessage[]; pending_preview: PreviewCard | null };

export type GenieDeps = {
  db: Db;
  // Undefined when no API key is configured: chat answers 503, confirming still works.
  model?: LanguageModel;
  modelId?: string;
  providerOptions?: Parameters<typeof generateText>[0]["providerOptions"];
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

type SeenDish = { id: string; name: string; price_rupees: number; spice_level: number; restaurant_id: string };
type Conversation = typeof genieConversations.$inferSelect;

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
  const add = (d: any, restaurantId: string) =>
    d?.id && found.push({ id: d.id, name: txt(d.name), price_rupees: d.price_rupees, spice_level: d.spice_level, restaurant_id: restaurantId });
  if (tool === "search_restaurants") for (const r of data.restaurants ?? []) for (const d of r.dishes ?? []) add(d, r.id);
  if (tool === "get_menu") for (const d of data.dishes ?? []) add(d, data.restaurant?.id);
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
  async function codeCall(mcp: GenieMcp, trace: TraceEntry[], name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const r = await mcp.call(name, args);
    trace.push(traceEntry(name, args, r, "genie"));
    return r;
  }

  function traceEntry(name: string, args: Record<string, unknown>, r: McpCallResult, by: TraceEntry["by"]): TraceEntry {
    const safeArgs = name === "place_order" ? { ...args, confirmation_id: "(held by Genie)" } : args;
    return { tool: name, args: safeArgs, ok: r.ok, summary: short(r.text), by, ...(!r.ok && { error_code: r.error.code }) };
  }

  // The user's yes (typed or the Confirm button) for the pending preview.
  async function confirmPending(user: AuthUser, conv: Conversation, mcp: GenieMcp, userText: string): Promise<TurnResult> {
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
    const placed = await codeCall(mcp, trace, "place_order", { confirmation_id: conv.pendingConfirmationId, acknowledgements });
    const cartResult = await codeCall(mcp, trace, "view_cart", {});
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
    await saveConversation(user.id, { state, pendingConfirmationId: null, pendingPreview: null, history: trim(history.concat({ role: "assistant", content: text })) });
    const message = await saveMessage(user.id, "assistant", text, data, at());
    return { message, state, cart };
  }

  async function modelTurn(user: AuthUser, conv: Conversation, mcp: GenieMcp, userText: string, model: LanguageModel): Promise<TurnResult> {
    const userAt = new Date();
    await saveMessage(user.id, "user", userText, {}, userAt);
    const trace: TraceEntry[] = [];
    let seen = conv.seenDishes as SeenDish[];
    // The latest successful preview in this turn; a later cart edit in the same turn voids it.
    let preview: Record<string, any> | null = null;
    let pendingId: string | null = null;
    const failures = new Map<string, number>();
    let loopStopped: string | null = null;

    const before = await codeCall(mcp, trace, "view_cart", {});
    const listed = await mcp.tools();
    const tools: ToolSet = {};
    for (const info of listed) {
      if (!(MODEL_TOOLS as readonly string[]).includes(info.name)) continue;
      const { $schema: _s, ...schema } = info.inputSchema;
      tools[info.name] = tool({
        description: info.description,
        inputSchema: jsonSchema(schema as Parameters<typeof jsonSchema>[0]),
        execute: async (input: unknown) => {
          const args = (input ?? {}) as Record<string, unknown>;
          const r = await mcp.call(info.name, args);
          trace.push(traceEntry(info.name, args, r, "model"));
          if (!r.ok) {
            const key = `${info.name}:${JSON.stringify(args)}`;
            const n = (failures.get(key) ?? 0) + 1;
            failures.set(key, n);
            if (n >= 2) loopStopped = r.error.code;
            return { error: { code: r.error.code, message: r.error.message, hint: r.error.hint } };
          }
          seen = rememberDishes(seen, r.data, info.name);
          if (info.name === "preview_order") {
            pendingId = String(r.data.confirmation_id);
            preview = r.data;
            const { confirmation_id: _id, expires_at: _e, ...shown } = r.data;
            return { ...(compactForModel(shown) as object), next_step: "Show this to the user and ask them to say yes to place it. The app places the order after their yes; you cannot." };
          }
          if (info.name === "add_to_cart") {
            preview = null;
            pendingId = null;
          }
          return compactForModel(r.data);
        },
      });
    }
    tools.ask_user = tool({
      description: "Ask the user one short clarifying question with 2 to 4 tappable options. Ends your turn. Use only when you cannot proceed; never ask about diet, allergens, city or budget.",
      inputSchema: z.object({ question: z.string().max(300), options: z.array(z.string().max(60)).min(2).max(4) }),
    });

    const history = conv.history as ModelMessage[];
    const system = systemPrompt({ profile: profileResponse(user), cart: cartForPrompt(before.ok ? before.data : null), seenDishes: seen });
    const started = Date.now();
    let text = "";
    let question: MessageData["question"];
    let usage: MessageData["usage"];
    let steps = 0;
    let error: string | undefined;
    try {
      const result = await generateText({
        model,
        system,
        messages: [...history, { role: "user", content: userText }],
        tools,
        temperature: 0,
        ...(deps.providerOptions && { providerOptions: deps.providerOptions }),
        maxRetries: 2,
        timeout: deps.turnTimeoutMs ?? TURN_TIMEOUT_MS,
        stopWhen: [stepCountIs(MAX_STEPS), hasToolCall("ask_user"), () => loopStopped !== null],
        // The last allowed step has no tools at all, so a turn that runs long still ends with
        // a reply (seen with Gemini when a dish doesn't exist in the city). toolChoice "none"
        // alone isn't enough: Gemini sometimes calls a tool anyway.
        prepareStep: ({ stepNumber }) => (stepNumber === MAX_STEPS - 1 ? { activeTools: [], system: `${system}

${LAST_STEP_NOTE}` } : undefined),
      });
      steps = result.steps.length;
      text = result.text.trim();
      const ask = result.steps.flatMap((s) => s.toolCalls).find((c) => c.toolName === "ask_user");
      if (ask) {
        const input = ask.input as { question: string; options: string[] };
        question = { question: input.question, options: input.options };
        text = text ? `${text}\n\n${input.question}` : input.question;
      }
      usage = { input_tokens: result.totalUsage.inputTokens ?? 0, output_tokens: result.totalUsage.outputTokens ?? 0 };
    } catch (err) {
      // The provider's message says what it rejected (a schema, a rate limit). The API key
      // travels in a header, never in these messages.
      const e = err as { name?: string; statusCode?: number; message?: string; lastError?: { statusCode?: number } };
      console.error(`genie: model call failed (${e.name ?? "Error"}${e.statusCode ? ` ${e.statusCode}` : ""}): ${short(String(e.message ?? ""), 500)}`);
      // A 429 (quota or rate limit, possibly after retries) is worth telling apart from an outage.
      error = (e.statusCode ?? e.lastError?.statusCode) === 429 ? "MODEL_RATE_LIMITED" : "MODEL_UNAVAILABLE";
    }

    if (loopStopped) {
      text = `I keep getting the same error (${loopStopped}), so I've stopped trying. Could you tell me what to change?`;
    } else if (error === "MODEL_RATE_LIMITED") {
      text = "Sorry, I've hit my language model's request limit for now. Nothing was ordered. Please try again in a minute.";
    } else if (error) {
      text = "Sorry, I couldn't reach my language model just now. Nothing was ordered. Please try again in a moment.";
    } else if (!text) {
      text = preview ? "Here's your order. Say yes to place it, or tell me what to change." : "Sorry, I couldn't work that out. Could you say it another way?";
    }

    const after = await codeCall(mcp, trace, "view_cart", {});
    const cart = after.ok ? after.data : null;
    // Only a turn that ends on a successful preview (and didn't fail) waits for a yes.
    const card = preview && pendingId && !error && !loopStopped ? previewCard(preview, randomBytes(9).toString("base64url")) : null;
    const state: GenieState = card ? "AWAITING_CONFIRMATION" : stateForCart(cart);
    await saveConversation(user.id, {
      state,
      pendingConfirmationId: card ? pendingId : null,
      pendingPreview: card,
      seenDishes: seen,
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

    async chat(user: AuthUser, token: string, text: string): Promise<TurnResult> {
      return exclusive(user.id, async () => {
        let conv = await loadConversation(user.id);
        const confirming = conv.state === "AWAITING_CONFIRMATION" && conv.pendingConfirmationId !== null && isConfirmation(text);
        if (!confirming && !deps.model) throw new HttpError(503, "genie_unavailable", "Genie has no language model configured (set GEMINI_API_KEY)");
        const mcp = await openMcp(deps.mcpUrl(), token);
        try {
          if (confirming) return await confirmPending(user, conv, mcp, text);
          if (conv.state === "AWAITING_CONFIRMATION") {
            // Not a yes: the preview is discarded and the message goes to the model.
            await saveConversation(user.id, { state: "BUILDING_CART", pendingConfirmationId: null, pendingPreview: null });
            conv = { ...conv, state: "BUILDING_CART", pendingConfirmationId: null, pendingPreview: null };
          }
          return await modelTurn(user, conv, mcp, text, deps.model!);
        } finally {
          await mcp.close();
        }
      });
    },

    // The Confirm button: only for the preview that is pending now.
    async confirm(user: AuthUser, token: string, previewRef: string): Promise<TurnResult> {
      return exclusive(user.id, async () => {
        const conv = await loadConversation(user.id);
        const pending = conv.pendingPreview as PreviewCard | null;
        if (conv.state !== "AWAITING_CONFIRMATION" || !conv.pendingConfirmationId || pending?.ref !== previewRef) {
          throw new HttpError(409, "preview_outdated", "This preview is no longer the one waiting for confirmation");
        }
        const mcp = await openMcp(deps.mcpUrl(), token);
        try {
          return await confirmPending(user, conv, mcp, "Confirm");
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

// Text-only history the model sees next turn, newest HISTORY_LIMIT messages.
function trim(history: ModelMessage[]): ModelMessage[] {
  return history.slice(-HISTORY_LIMIT);
}
