import { MAX_QUANTITY } from "../services/cart";
import { isConfirmation } from "./matcher";

// Cart requests Genie handles in code, without the model.

// "Empty my cart", "clear the cart", "start a new cart", "cart khali karo". A question
// about the cart ("is my cart empty?", "why did you clear my cart?") or a negation
// ("don't clear my cart") is not a request.
const EMPTY_CART =
  /\b(?:empty|clear|reset|wipe)\s+(?:out\s+)?(?:(?:my|the|your|this)\s+)?(?:whole\s+|entire\s+)?cart\b|\bcart\s+(?:khali|clear|empty)\s*(?:karo|kar\s*do|kardo|kijiye)?|\bremove\s+everything\b|\bstart\s+(?:a\s+)?(?:new|fresh)\s+cart\b/gi;
const ABOUT_THE_CART = /^\s*(?:why|did|has|have|was|is|were|when|how come|who)\b/i;
const NEGATED = /\b(?:no|not|don't|dont|do not|never|nahi|nahin|mat|keep)\b/i;
// "Empty it", in answer to Genie asking whether to.
const EMPTY_IT = /\b(?:empty|clear|replace|reset)\s+(?:it|that)\b/gi;
// Words that may surround the request without asking for anything more.
const FILLER = new Set([
  "please", "pls", "plz", "now", "and", "just", "can", "could", "you", "kindly", "thanks", "thank", "first", "ji", "hey", "genie", "it",
  "yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go", "ahead", "do", "haan", "ha", "han", "theek", "thik", "hai", "kar", "chalo",
]);

const has = (re: RegExp, text: string) => {
  re.lastIndex = 0;
  return re.test(text);
};

export function wantsEmptyCart(text: string): boolean {
  return has(EMPTY_CART, text) && !ABOUT_THE_CART.test(text) && !NEGATED.test(text);
}

// A yes to "shall I empty your cart?": the confirmation matcher's yes, "yes, empty it",
// or asking for it outright.
export function agreesToEmpty(text: string): boolean {
  if (isConfirmation(text)) return true;
  if (text.includes("?") || NEGATED.test(text)) return false;
  return /^\s*(?:yes|yeah|yep|yup|haan|sure|ok|okay)\b/i.test(text) || /^\s*(?:empty|clear|replace)\s+(?:it|that)\b/i.test(text) || wantsEmptyCart(text);
}

// True when the message asks for nothing but the empty cart (no dish, no other request),
// so code can answer it without the model.
export function nothingButEmpty(text: string): boolean {
  const rest = text.replace(EMPTY_CART, " ").replace(EMPTY_IT, " ").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  return rest.every((w) => FILLER.has(w));
}

// Genie's last reply asked whether to empty (or replace) the cart, so a yes means "empty it".
const ASKS_TO_EMPTY =
  /\b(?:empty|clear|replace|reset)\b[^.?!]*\bcart\b[^.!]*\?|\bcart\b[^.?!]*\b(?:emptied|cleared|replaced)\b[^.!]*\?|\bstart\s+(?:a\s+)?(?:new|fresh)\s+cart\b[^.!]*\?/i;
export const asksToEmptyCart = (reply: string) => ASKS_TO_EMPTY.test(reply);

// Twiggy takes at most this many of one dish per order.
export const MAX_PER_DISH = MAX_QUANTITY;

// Units after a number that make it something other than a count of dishes ("300 rupees",
// "30 minutes", "for 12 people", "300 se kam") and words before one that make it money
// or time ("under 300", "Rs 300", "in 45").
const NOT_A_COUNT_AFTER = new Set([
  "rs", "rupee", "rupees", "inr", "bucks", "k", "min", "mins", "minute", "minutes", "hr", "hrs", "hour", "hours", "km", "am", "pm",
  "people", "person", "persons", "guests", "se", "ka", "ki", "ke", "tak", "mein", "each", "only", "percent", "star", "stars",
]);
const NOT_A_COUNT_BEFORE = new Set(["under", "below", "less", "budget", "upto", "limit", "within", "than", "rs", "rs.", "inr", "in", "by", "at", "around", "about", "max", "maximum", "over", "above", "rated", "rating"]);

// A count that ends an edit of the cart: "make it 15", "set it to 12", "add 20 please".
const EDIT_TO_COUNT =
  /\b(?:make|set|change|increase|bump|update|add|order|want|need)\s+(?:(?:it|that|them|this|those|these|mine|the\s+(?!limit|budget|total|max|price)\w+)\s+)?(?:up\s+)?(?:to\s+)?(\d{1,3})\s*(?:please|pls)?[.!]*\s*$/i;

// The largest count of one dish above the limit that the message asks for ("15 paneer
// tikka", "15 x dosa", "15 plates of biryani", "make it 15"), or null when there is none.
export function tooManyOfOne(text: string): number | null {
  const edit = EDIT_TO_COUNT.exec(text);
  let most: number | null = edit && Number(edit[1]) > MAX_PER_DISH ? Number(edit[1]) : null;
  for (const m of text.matchAll(/(?<![\w₹.,])(\d{1,3})\s*(?:x\s*)?([a-z]+)/gi)) {
    const n = Number(m[1]);
    if (n <= MAX_PER_DISH) continue;
    if (NOT_A_COUNT_AFTER.has(m[2]!.toLowerCase())) continue;
    const before = /(\S+)\s*$/.exec(text.slice(0, m.index))?.[1]?.toLowerCase();
    if (before && NOT_A_COUNT_BEFORE.has(before)) continue;
    most = Math.max(most ?? 0, n);
  }
  return most;
}

// The sentence a reply must carry when the user asked for more than the limit.
export function perDishLimitNote(asked: number | null): string {
  return asked && asked > MAX_PER_DISH
    ? `You asked for ${asked}, but I can add at most ${MAX_PER_DISH} of one dish per order.`
    : `I can add at most ${MAX_PER_DISH} of one dish per order.`;
}
export const mentionsPerDishLimit = (text: string) => new RegExp(`\\b${MAX_PER_DISH}\\b`).test(text);
