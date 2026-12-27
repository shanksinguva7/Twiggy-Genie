import { MAX_QUANTITY } from "../services/cart";
import { budgetChange } from "./budget";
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

// An edit of a dish already in the cart, with no dish named: "make it two", "change that to
// 3", "one more", "double it". With an empty cart there is nothing to edit.
const EDITS_CART =
  /^\s*(?:(?:ok|okay|please|pls|actually|and)[,\s]+)*(?:(?:make|change|set|update|turn)\s+(?:it|that|them|this|those|these|mine)\s+(?:to\s+|into\s+)?(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|double)|double\s+(?:it|that|them)|(?:add\s+)?(?:one|1)\s+more|another\s+one|remove\s+(?:it|that|one))\b(?:\s+(?:please|pls|now))?[\s.!?]*$/i;
export const editsCart = (text: string) => EDITS_CART.test(text);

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

const NUMBER_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

// Every count of a dish the message asks for: "10 paneer biryanis", "15 x dosa", "two
// dosas", "15 plates of biryani", "make it 15". Money, times, party sizes and a new default
// budget ("change my budget to 800 and ...") aren't counts.
function dishCounts(message: string): number[] {
  const budget = budgetChange(message);
  const text = budget ? message.replace(budget.phrase, " ") : message;
  const counts: number[] = [];
  const edit = EDIT_TO_COUNT.exec(text);
  if (edit) counts.push(Number(edit[1]));
  for (const m of text.matchAll(/(?<![\w₹.,])(\d{1,3}|two|three|four|five|six|seven|eight|nine|ten)\s*(?:x\s*)?([a-z]+)/gi)) {
    if (NOT_A_COUNT_AFTER.has(m[2]!.toLowerCase())) continue;
    const before = /(\S+)\s*$/.exec(text.slice(0, m.index))?.[1]?.toLowerCase();
    if (before && NOT_A_COUNT_BEFORE.has(before)) continue;
    counts.push(NUMBER_WORDS[m[1]!.toLowerCase()] ?? Number(m[1]));
  }
  return counts.filter((n) => n > 0);
}

// The largest count of one dish above the limit that the message asks for, or null.
export function tooManyOfOne(text: string): number | null {
  const over = dishCounts(text).filter((n) => n > MAX_PER_DISH);
  return over.length ? Math.max(...over) : null;
}

// How many of a dish the message asks for when it's more than one ("order 10 paneer
// biryanis" → 10, "two dosas" → 2), capped at the limit; null when it names no count.
export function portionsAsked(text: string): number | null {
  const counts = dishCounts(text).filter((n) => n > 1);
  return counts.length ? Math.min(Math.max(...counts), MAX_PER_DISH) : null;
}

// The sentence a reply must carry when the user asked for more than the limit.
export function perDishLimitNote(asked: number | null): string {
  return asked && asked > MAX_PER_DISH
    ? `You asked for ${asked}, but I can add at most ${MAX_PER_DISH} of one dish per order.`
    : `I can add at most ${MAX_PER_DISH} of one dish per order.`;
}
export const mentionsPerDishLimit = (text: string) => new RegExp(`\\b${MAX_PER_DISH}\\b`).test(text);
