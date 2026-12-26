import { KNOWN_ALLERGENS, normaliseAllergen, type KnownAllergen } from "../profile";

// Limits the user states in chat: "under 150", "300 each", "in 30 minutes", "no peanuts",
// "veg only". Code reads them from every user message and keeps them for the conversation,
// so a follow-up ("South Indian then") can't lose them. They narrow every search and are
// checked against the cart before every preview. A newer value replaces the older one
// ("make it under 400"); "no budget" or "no rush" clears one. Chat can add allergens and
// veg-only on top of the profile (which the server enforces anyway), and can take back only
// what chat added. Cleared after an order is placed: the next request starts fresh.

export type Limits = {
  // "under 300": the cart total (docs/data-audit.md: max_total is a cart-total cap).
  max_total_rupees?: number;
  // "300 each", "under 300 per dish".
  max_price_rupees?: number;
  max_eta_min?: number;
  avoid_allergens?: KnownAllergen[];
  veg_only?: boolean;
};

const NUM = String.raw`(\d{1,3}(?:,\d{2,3})+|\d+)`;
const CUR = String.raw`(?:rs\.?|₹|inr|rupees?)?`;
const MONEY_WORDS = String.raw`under|below|less than|within|up ?to|max(?:imum)?|at most|no more than|not more than|budget(?: of| is)?|limit(?: to| of| is| at)?|cap(?: of| at)?`;
const MONEY_BEFORE = new RegExp(String.raw`\b(?:${MONEY_WORDS})\s*${CUR}\s*${NUM}`, "g");
// Hinglish: "300 se kam", "300 rupaye tak", "300 ke andar".
const MONEY_AFTER = new RegExp(String.raw`${CUR}\s*${NUM}\s*(?:rs|rupaye|rupees?|₹)?\s*(?:se kam|se neeche|ke andar|ke under|tak)\b`, "g");
// A number followed by one of these is not money ("under 30 minutes", "up to 4 people").
const NOT_MONEY = /^\s*(?:min|mins|minutes?|hrs?|hours?|km|people|persons?|portions?|plates?|pcs|pieces?|items?|dishes|stars?)\b/;
const PER_DISH = /^\s*(?:rs|rupees?)?\s*(?:each|per (?:dish|item|plate|portion|person|head)|a (?:dish|plate)|ek)\b/;
const CLEAR_MONEY =
  /\b(?:no budget|no (?:price )?limit|any price|(?:price|budget|cost) (?:doesn'?t|does not|won'?t) matter|ignore (?:the |my )?(?:budget|limit|price limit)|remove (?:the |my )?(?:budget|limit)|budget ki chinta mat)\b/;

const ETA_BEFORE = /\b(?:in|within|under|less than|below|by|max(?:imum)?|at most|up ?to)\s*(\d{1,3})\s*(?:min|mins|minutes?)\b/g;
const ETA_AFTER = /\b(\d{1,3})\s*(?:min|mins|minutes?)\s*(?:mein|me|ke andar|tak)\b/g;
const ETA_HOURS = /\b(?:in|within|under)\s*(an|one|\d)\s*hours?\b/g;
const CLEAR_ETA = /\b(?:no rush|any ?time (?:is )?(?:fine|ok|okay)|(?:time|eta) (?:doesn'?t|does not) matter|no time limit|jaldi nahi)\b/;

const AVOID = /\b(?:no|without|avoid|allergic to|allergy to|free of|nothing with|bina)\s+([a-z][a-z ,&/-]{0,60})/g;
const FREE = /\b([a-z_]+)[- ]free\b/g;
const ALLOW = /\b(?:i can (?:have|eat)|fine with|ok with|okay with)\s+([a-z_]+)|\b([a-z_]+) is (?:fine|ok|okay)\b/g;
const CONNECTORS = new Set(["and", "or", "&", "/", ",", "any", "please"]);

const NONVEG = /\bnon[- ]?veg(?:etarian)?\b/g;
const VEG_ONLY = /\b(?:veg only|only veg|pure veg|vegetarian|veg food|veg dish(?:es)?|i(?:'m| am) veg)\b/;

const known = (word: string): KnownAllergen | null => {
  const a = normaliseAllergen(word);
  return (KNOWN_ALLERGENS as readonly string[]).includes(a) ? (a as KnownAllergen) : null;
};
const rupees = (raw: string) => Number(raw.replace(/,/g, ""));

// The allergens named at the start of a phrase: "peanuts and cashews under 300" -> peanut, tree_nut.
function allergensIn(phrase: string): KnownAllergen[] {
  const out: KnownAllergen[] = [];
  const words = phrase.split(/\s+|(?=[,&/])|(?<=[,&/])/).filter(Boolean).map((w) => (CONNECTORS.has(w) ? w : w.replace(/[^a-z_]/g, "")));
  for (let i = 0; i < words.length; i++) {
    if (CONNECTORS.has(words[i]!)) continue;
    // Two-word names first: "tree nuts".
    const pair = words[i + 1] && known(`${words[i]}_${words[i + 1]}`);
    if (pair) {
      out.push(pair);
      i++;
      continue;
    }
    const a = known(words[i]!);
    if (!a) break;
    out.push(a);
  }
  return out;
}

// The limits after this message. Returns the same object when nothing changed.
export function updateLimits(prev: Limits, message: string): Limits {
  const text = message.toLowerCase().replace(/\s+/g, " ");
  const next: Limits = { ...prev };

  if (CLEAR_MONEY.test(text)) {
    delete next.max_total_rupees;
    delete next.max_price_rupees;
  }
  // The last amount stated wins: "not under 300, make it under 400".
  const money: { at: number; value: number; perDish: boolean }[] = [];
  for (const re of [MONEY_BEFORE, MONEY_AFTER]) {
    for (const m of text.matchAll(re)) {
      const rest = text.slice(m.index + m[0].length);
      if (re === MONEY_BEFORE && NOT_MONEY.test(rest)) continue;
      const value = rupees(m[1]!);
      if (value >= 10 && value <= 100_000) money.push({ at: m.index, value, perDish: PER_DISH.test(rest) });
    }
  }
  const lastMoney = money.sort((a, b) => a.at - b.at).at(-1);
  if (lastMoney?.perDish) next.max_price_rupees = lastMoney.value;
  else if (lastMoney) next.max_total_rupees = lastMoney.value;

  if (CLEAR_ETA.test(text)) delete next.max_eta_min;
  const eta: { at: number; value: number }[] = [];
  for (const re of [ETA_BEFORE, ETA_AFTER]) for (const m of text.matchAll(re)) eta.push({ at: m.index, value: Number(m[1]) });
  for (const m of text.matchAll(ETA_HOURS)) eta.push({ at: m.index, value: 60 * (/^\d$/.test(m[1]!) ? Number(m[1]) : 1) });
  const lastEta = eta.filter((e) => e.value >= 5 && e.value <= 240).sort((a, b) => a.at - b.at).at(-1);
  if (lastEta) next.max_eta_min = lastEta.value;

  const avoid = new Set(next.avoid_allergens ?? []);
  for (const m of text.matchAll(ALLOW)) {
    const a = known(m[1] ?? m[2] ?? "");
    if (a) avoid.delete(a);
  }
  for (const m of text.matchAll(AVOID)) for (const a of allergensIn(m[1]!)) avoid.add(a);
  for (const m of text.matchAll(FREE)) {
    const a = known(m[1]!);
    if (a) avoid.add(a);
  }
  if (avoid.size) next.avoid_allergens = [...avoid].sort();
  else delete next.avoid_allergens;

  // "non-veg" contains "veg": take it out before looking for a veg-only request.
  const withoutNonveg = text.replace(NONVEG, " ");
  if (withoutNonveg !== text) delete next.veg_only;
  else if (VEG_ONLY.test(text)) next.veg_only = true;

  return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
}

export const hasLimits = (l: Limits) => Object.keys(l).length > 0;

// Search and menu arguments narrowed to the limits, keeping the model's own when stricter.
// A dish dearer than the whole budget can't fit, so the total cap is also a price cap.
export function narrowSearch(l: Limits, tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (tool !== "search_restaurants" && tool !== "get_menu") return args;
  const out = { ...args };
  const stricter = (key: string, cap: number | undefined) => {
    if (cap === undefined) return;
    const own = typeof out[key] === "number" ? (out[key] as number) : Infinity;
    out[key] = Math.min(own, cap);
  };
  const priceCap = Math.min(l.max_price_rupees ?? Infinity, l.max_total_rupees ?? Infinity);
  stricter("max_price", Number.isFinite(priceCap) ? priceCap : undefined);
  if (tool === "search_restaurants") stricter("max_eta_min", l.max_eta_min);
  if (l.veg_only) out.veg_only = true;
  return out;
}

export type DishFacts = { name: string; veg_type?: string; allergens?: string[] | null };
type CartLine = { dish_id: string; quantity: number; unit_price_rupees: number };
export type CartFacts = { lines: CartLine[]; total_rupees: number; eta: { minutes: number } | null };

// Why the cart breaks the limits, one sentence each. Empty when it fits.
export function checkCart(l: Limits, cart: CartFacts, dish: (id: string) => DishFacts | undefined): string[] {
  const out: string[] = [];
  if (l.max_total_rupees !== undefined && cart.total_rupees > l.max_total_rupees)
    out.push(`The total is Rs ${cart.total_rupees}, over the user's limit of Rs ${l.max_total_rupees}.`);
  if (l.max_eta_min !== undefined && cart.eta && cart.eta.minutes > l.max_eta_min)
    out.push(`Delivery takes ${cart.eta.minutes} minutes, over the user's limit of ${l.max_eta_min} minutes.`);
  for (const line of cart.lines) {
    const d = dish(line.dish_id);
    const name = d?.name ?? line.dish_id;
    if (l.max_price_rupees !== undefined && line.unit_price_rupees > l.max_price_rupees)
      out.push(`${name} costs Rs ${line.unit_price_rupees}, over the user's limit of Rs ${l.max_price_rupees} per dish.`);
    if (l.veg_only && d?.veg_type !== "veg") out.push(d?.veg_type ? `${name} is ${d.veg_type}, and the user asked for veg only.` : `${name}: no veg information, and the user asked for veg only.`);
    for (const a of l.avoid_allergens ?? []) {
      if (!d || !Array.isArray(d.allergens)) {
        out.push(`${name}: no allergen information, and the user asked to avoid ${a}.`);
        break;
      }
      if (d.allergens.includes(a)) out.push(`${name} contains ${a}, which the user asked to avoid.`);
    }
  }
  return out;
}
