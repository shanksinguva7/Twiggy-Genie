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

export type Profile = { diet: Diet; allergens: string[]; city: string; city_served: boolean; budget: number | null; effective_budget: number };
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
};
export type GenieState = "BROWSING" | "BUILDING_CART" | "AWAITING_CONFIRMATION";
export type Conversation = { configured: boolean; model: string | null; state: GenieState; messages: GenieMessage[]; pending_preview: PreviewCard | null };
export type TurnResult = { message: GenieMessage; state: GenieState; cart: Cart | null };
