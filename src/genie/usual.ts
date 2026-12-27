// G2 preference memory: "order my usual", "my usual from Test Kitchen Two", "mera usual
// mangwa do", "Test Kitchen Two se mera usual". Read in code from the user's own message,
// and answered from this user's own past orders (agent.ts); the model is not involved.

export type UsualRequest = { restaurant: string | null };

const ASKS_USUAL = /\b(?:my|the)\s+usual\b|\busual\s+order\b|\b(?:mera|apna)\s+usual\b|\bhamesha\s+(?:wala|vala)\b|\bwahi\s+(?:purana|wala)\s+order\b/i;
const FROM_EN = /\busual\b(?:\s+order)?\s+from\s+(.+?)\s*[?.!]*$/i;
const FROM_HI = /([\p{L}\p{N}' &.-]+?)\s+se\s+(?:mera|apna)\s+(?:usual|hamesha\s+wala)\b/iu;
const NEGATED = /\b(?:not|don'?t|do not|never|nahi|nahin|mat)\b/i;

// The request, or null when the message doesn't ask for the usual.
export function usualRequest(text: string): UsualRequest | null {
  if (!ASKS_USUAL.test(text) || NEGATED.test(text)) return null;
  const from = FROM_EN.exec(text)?.[1] ?? FROM_HI.exec(text)?.[1] ?? null;
  const restaurant = from?.replace(/\b(?:please|pls|again|today|now|mujhe|bhai|ji|aaj|zara)\b/gi, " ").replace(/\s+/g, " ").trim() || null;
  return { restaurant };
}

export type PastLine = { dish_id: string; name: string; quantity: number };
export type PastOrder = { restaurant_id: string; restaurant_name: string; placed_at: Date; lines: PastLine[] };
export type Usual = PastOrder & { times: number };

const words = (s: string) => s.toLowerCase().replace(/'s\b/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && w !== "the");

// True when every word the user said ("Meghana's", "test kitchen two") is in the name.
export function namesRestaurant(name: string, said: string): boolean {
  const have = new Set(words(name));
  const want = words(said);
  return want.length > 0 && want.every((w) => have.has(w));
}

// The order placed most often (the same restaurant, dishes and quantities), ties to the
// latest; only from one restaurant when the user named it. Cancelled orders are never passed in.
export function pickUsual(orders: readonly PastOrder[], restaurant: string | null): Usual | null {
  const groups = new Map<string, Usual>();
  for (const o of orders) {
    if (restaurant && !namesRestaurant(o.restaurant_name, restaurant)) continue;
    const key = `${o.restaurant_id}|${[...o.lines].sort((a, b) => a.dish_id.localeCompare(b.dish_id)).map((l) => `${l.dish_id}x${l.quantity}`).join(",")}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { ...o, times: 1 });
    else groups.set(key, { ...(o.placed_at > g.placed_at ? o : g), times: g.times + 1 });
  }
  let best: Usual | null = null;
  for (const g of groups.values()) if (!best || g.times > best.times || (g.times === best.times && g.placed_at > best.placed_at)) best = g;
  return best;
}
