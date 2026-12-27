// Thin client for /api. The bearer token lives in localStorage (per browser only); every
// access is guarded because storage can be unavailable (private windows, blocked storage).

const TOKEN_KEY = "twiggy_token";

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage unavailable: the session lasts until the tab closes.
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown; token?: string | null } = {}): Promise<T> {
  const token = opts.token === undefined ? getToken() : opts.token;
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
    headers: { ...(opts.body !== undefined && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? "http_error", data?.error?.message ?? `Request failed (${res.status})`);
  return data as T;
}

// ---------- shapes the UI reads (subsets of the API responses) ----------

export type Untrusted = { untrusted_text: string };
export const text = (v: Untrusted | string | null | undefined) => (v && typeof v === "object" ? v.untrusted_text : (v ?? ""));

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];
export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];

export type Profile = {
  diet: Diet;
  allergens: string[];
  city: string;
  city_served: boolean;
  budget: number | null;
  effective_budget: number;
  address: { line: string; area: string | null } | null;
  eta_from: string;
};
export type Me = { id: string; email: string | null; is_eval: boolean; profile: Profile };

export type Warning = { code: string; message: string };
export type Cart = {
  restaurant: { id: string; name: Untrusted; is_open: boolean } | null;
  lines: { dish_id: string; name: Untrusted; quantity: number; unit_price_rupees: number; line_total_rupees: number }[];
  item_count: number;
  total_rupees: number;
  eta: { minutes: number } | null;
  warnings: Warning[];
};

export type Order = {
  order_id: string;
  status: string;
  restaurant: { id: string; name: Untrusted };
  lines: { dish_id: string; name: Untrusted; quantity: number; line_total_rupees: number }[];
  total_rupees: number;
  eta: { minutes: number };
  history: { status: string; at: string }[];
  remaining_minutes: number;
  cancellable: boolean;
};

export type TraceEntry = { tool: string; args: Record<string, unknown>; ok: boolean; summary: string; by: "model" | "genie"; error_code?: string };
export type PreviewCard = {
  ref: string;
  restaurant: { id: string; name: string } | null;
  lines: { dish_id: string; name: string; quantity: number; line_total_rupees: number }[];
  total_rupees: number;
  eta_minutes: number | null;
  warnings: Warning[];
  required_acknowledgements: string[];
  expires_at: string;
  high_value_confirmed: boolean;
};
export type OrderCard = { order_id: string; status: string; restaurant: string; total_rupees: number; eta_minutes: number; expected_delivery_at: string };
export type GenieMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  created_at: string;
  trace?: TraceEntry[];
  preview?: PreviewCard;
  question?: { question: string; options: string[] };
  order?: OrderCard;
  error?: string;
  latency_ms?: number;
  // A live order update (G3), shown in the chat but not stored with the conversation.
  kind?: "status";
};
export type GenieState = "BROWSING" | "BUILDING_CART" | "AWAITING_CONFIRMATION";
export type Conversation = { configured: boolean; model: string | null; state: GenieState; messages: GenieMessage[]; pending_preview: PreviewCard | null };
export type TurnResult = { message: GenieMessage; state: GenieState; cart: Cart | null; profile_updated?: boolean };

// ---------- live order tracking (G3) ----------

export type OrderStatusEvent = { order_id: string; status: string; restaurant: string; at: string | null; remaining_minutes: number; expected_delivery_at: string };
export const FINAL_ORDER_STATUSES = ["DELIVERED", "CANCELLED"];

// Follows one order's status over server-sent events, with the token in the header (never
// the URL). Resolves when the order is delivered or cancelled; throws if the connection drops.
export async function followOrder(orderId: string, onStatus: (e: OrderStatusEvent) => void, signal: AbortSignal): Promise<void> {
  const token = getToken();
  const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/events`, { headers: { accept: "text/event-stream", ...(token && { authorization: `Bearer ${token}` }) }, signal });
  if (!res.ok || !res.body) throw new ApiError(res.status, "tracking_failed", `Tracking failed (${res.status})`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new ApiError(502, "tracking_dropped", "The tracking connection closed");
    buffer += value;
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (!event || !data) continue; // the heartbeat comment
      if (event === "status") onStatus(JSON.parse(data) as OrderStatusEvent);
      if (event === "end") {
        void reader.cancel();
        return;
      }
      if (event === "error") throw new ApiError(500, "tracking_failed", "Tracking stopped");
    }
  }
}

// ---------- streaming turns ----------

export type GenieEvent =
  | { type: "tool_start"; tool: string; args: Record<string, unknown>; by: TraceEntry["by"] }
  | { type: "tool"; entry: TraceEntry }
  | { type: "text"; text: string }
  | { type: "text_reset" };

// POSTs to a Genie /stream endpoint and reads its server-sent events. Each event goes to
// onEvent as it arrives; the promise resolves with the final TurnResult ("done"). An error
// before the stream starts comes back as JSON, as from api().
export async function streamTurn(path: string, body: unknown, onEvent: (e: GenieEvent) => void): Promise<TurnResult> {
  const token = getToken();
  const res = await fetch(`/api${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream", ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.headers.get("content-type")?.startsWith("text/event-stream") || !res.body) {
    const data = await res.json().catch(() => null);
    throw new ApiError(res.status, data?.error?.code ?? "http_error", data?.error?.message ?? `Request failed (${res.status})`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (!event || !data) continue; // a ": ping" comment
      const payload = JSON.parse(data);
      if (event === "done") {
        void reader.cancel();
        return payload as TurnResult;
      }
      if (event === "error") throw new ApiError(500, payload.error?.code ?? "stream_error", payload.error?.message ?? "Genie stopped unexpectedly");
      onEvent(payload as GenieEvent);
    }
  }
  throw new ApiError(502, "stream_ended", "The connection to Genie closed before the reply finished");
}
