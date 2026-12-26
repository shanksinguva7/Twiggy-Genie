import { isConfirmation } from "./matcher";

// Genie adds only dishes the user picked. The model shows candidates with offer_dishes;
// code builds each option's label from the search data (name, restaurant, price, rating,
// ETA) and stores the list. The user's next message is resolved against that list here,
// by tapping a label, a number ("the second one"), the dish's name or, for a single
// offer, a plain yes. A dish id typed by the user ("add D0754") is a pick too.

export type OfferedDish = { dish_id: string; name: string; restaurant_name: string; restaurant_id?: string; label: string };
export type Choices = { offered: OfferedDish[]; chosen: string[] };
export const NO_CHOICES: Choices = { offered: [], chosen: [] };
export const MAX_OFFERED = 4;
const MAX_CHOSEN = 10;

export type OfferFacts = { name: string; restaurant_name: string; price_rupees: number; rating?: number; eta_min?: number | null };

// "Mysore Masala Dosa · Sweet Corner 85 · Rs 272 · rated 4.3 · 22 min"
export function labelFor(d: OfferFacts): string {
  return [d.name, d.restaurant_name, `Rs ${d.price_rupees.toLocaleString("en-IN")}`, d.rating !== undefined && `rated ${d.rating}`, d.eta_min && `${d.eta_min} min`].filter(Boolean).join(" · ");
}

const ORDINALS: Record<string, number> = {
  "1": 0, first: 0, "1st": 0, one: 0, pehla: 0, pehli: 0,
  "2": 1, second: 1, "2nd": 1, two: 1, doosra: 1, dusra: 1,
  "3": 2, third: 2, "3rd": 2, three: 2, teesra: 2,
  "4": 3, fourth: 3, "4th": 3, four: 3,
};
const ORDINAL = /^(?:the\s+)?(?:option\s+|number\s+|no\.?\s*)?(\w+)(?:\s+(?:one|option|wala|vala))?(?:\s+please)?[.!]?$/;
// Dish ids look like D0754: a capital D, optionally letters, then digits.
const DISH_ID = /\bD[A-Z]{0,6}\d{2,5}\b/g;
// Words worth matching: 3+ letters, or a number ("Sweet Corner 85").
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 || /^\d+$/.test(w));

export const dishIdsIn = (message: string) => [...message.matchAll(DISH_ID)].map((m) => m[0]);

// The offered dish this message picks, or null when it picks none or is ambiguous.
export function resolveChoice(offered: readonly OfferedDish[], message: string): string | null {
  if (!offered.length) return null;
  const text = message.trim().toLowerCase();
  const byLabel = offered.find((o) => o.label.toLowerCase() === text);
  if (byLabel) return byLabel.dish_id;
  const ord = text.match(ORDINAL);
  if (ord) {
    const i = ord[1] === "last" ? offered.length - 1 : ORDINALS[ord[1]!];
    if (i !== undefined && offered[i]) return offered[i].dish_id;
  }
  if (offered.length === 1 && isConfirmation(message)) return offered[0]!.dish_id;
  // Every word of the dish name in the message; the restaurant's name breaks a tie.
  const said = new Set(words(text));
  // A size or variant in brackets ("(Regular)") needn't be said.
  const named = offered.filter((o) => words(o.name.replace(/\(.*?\)/g, " ")).every((w) => said.has(w)));
  if (named.length === 1) return named[0]!.dish_id;
  const narrowed = named.filter((o) => words(o.restaurant_name).some((w) => said.has(w)));
  return narrowed.length === 1 ? narrowed[0]!.dish_id : null;
}

// The choices after this message: the picked dish (or typed ids) join `chosen`.
export function updateChoices(prev: Choices, message: string): Choices {
  const picked = [resolveChoice(prev.offered, message), ...dishIdsIn(message)].filter((id): id is string => Boolean(id));
  if (!picked.length) return prev;
  return { ...prev, chosen: [...new Set([...picked, ...prev.chosen])].slice(0, MAX_CHOSEN) };
}
