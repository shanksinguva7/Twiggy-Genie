// The tool trace in plain words: one sentence per step, saying what Genie did and whether it
// worked, with no JSON, raw arguments or ids. Only the display changes; the calls and the
// stored trace stay as they are.

export type Step = { tool: string; args: Record<string, unknown>; ok?: boolean; error_code?: string };

// Dataset ids (R001, D0754) mean nothing to a user.
const IDS = /\s*\((?:\s*[RD]\d{3,4}\s*,?)+\)|\b[RD]\d{3,4}\b/g;
export const withoutIds = (text: string) => text.replace(IDS, "").replace(/ {2,}/g, " ").replace(/\s+([.,!?])/g, "$1").trim();

const REASONS: Record<string, string> = {
  ALLERGEN_CONFLICT: "it contains one of your allergens",
  DIET_CONFLICT: "it doesn't fit your diet",
  MISSING_DATA: "its allergen information is missing",
  RESTAURANT_CLOSED: "the restaurant is closed",
  DISH_UNAVAILABLE: "the dish isn't available",
  NOT_FOUND: "it wasn't found",
  NOT_CHOSEN: "you hadn't picked that dish",
  INVALID_OFFER: "some of those dishes couldn't be offered",
  UNGROUNDED_OPTIONS: "the choices weren't from the search results",
  USER_LIMIT: "it doesn't fit the limits you set",
  QUANTITY_LIMIT: "an order takes at most 10 of one dish",
  CART_EMPTY: "the cart is empty",
  CART_RESTAURANT_MISMATCH: "the cart has dishes from another restaurant",
  CONFIRMATION_REQUIRED: "the order summary had to be confirmed first",
  CONFIRMATION_EXPIRED: "the order summary had expired",
  CONFIRMATION_STALE: "the cart changed after the order summary",
  CONFIRMATION_INVALID: "the order summary was no longer valid",
  CONFIRMATION_USED: "that order summary was already used",
  ACK_REQUIRED: "an order above Rs 2,000 needs a second yes",
  CANCEL_NOT_ALLOWED: "the order can no longer be cancelled",
  CITY_NOT_SERVED: "your city isn't served yet",
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? withoutIds(v.trim()) : undefined);

// "veg only, up to Rs 300, within 30 minutes" from search or menu filters.
function filters(a: Record<string, unknown>): string {
  const f = [
    a.veg_only === true && "veg only",
    num(a.max_price) !== undefined && `up to Rs ${num(a.max_price)}`,
    num(a.min_rating) !== undefined && `rated ${num(a.min_rating)} or more`,
    num(a.max_eta_min) !== undefined && `within ${num(a.max_eta_min)} minutes`,
    str(a.spice_level) && `${str(a.spice_level)}`,
    num(a.max_spice) !== undefined && `spice ${num(a.max_spice)} or less`,
  ].filter(Boolean);
  return f.length ? ` (${f.join(", ")})` : "";
}

// What the step did, as [past tense, infinitive]: "Searched restaurants", "search restaurants".
function action(s: Step, dishName: (id: unknown) => string): [string, string] {
  const a = s.args ?? {};
  switch (s.tool) {
    case "search_restaurants": {
      const what = str(a.query) ? ` for "${str(a.query)}"` : str(a.cuisine) ? ` for ${str(a.cuisine)} food` : "";
      return [`Searched restaurants${what}${filters(a)}`, "search restaurants"];
    }
    case "get_menu":
      return [`Read a restaurant's menu${filters(a)}`, "read the menu"];
    case "add_to_cart": {
      const dish = dishName(a.dish_id);
      const q = num(a.quantity) ?? 1;
      const replacing = a.replace_cart === true ? ", replacing the cart" : "";
      if (q === 0) return [`Removed ${dish} from the cart`, `remove ${dish}`];
      if (a.mode === "set") return [`Changed ${dish} to ${q} in the cart${replacing}`, `change ${dish}`];
      return [`Added ${q} × ${dish} to the cart${replacing}`, `add ${dish}`];
    }
    case "view_cart":
      return ["Checked the cart", "check the cart"];
    case "preview_order":
      return ["Prepared the order summary", "prepare the order summary"];
    case "place_order":
      return ["Placed the order", "place the order"];
    case "track_order":
      return ["Checked the order's status", "check the order's status"];
    case "cancel_order":
      return ["Cancelled the order", "cancel the order"];
    case "offer_dishes": {
      const n = Array.isArray(a.dish_ids) ? a.dish_ids.length : 0;
      return [n ? `Showed you ${n} dish${n === 1 ? "" : "es"} to choose from` : "Showed you dishes to choose from", "show those dishes"];
    }
    case "ask_user":
      return ["Asked you a question", "ask that question"];
    default:
      return ["Ran a step", "finish a step"];
  }
}

// One plain sentence for a finished step. names maps dish ids to names where the turn knows them.
export function describeStep(s: Step, names: Record<string, string> = {}): string {
  const dishName = (id: unknown) => (typeof id === "string" && names[id] ? withoutIds(names[id]!) : "a dish");
  const [done, todo] = action(s, dishName);
  if (s.ok !== false) return `${done}.`;
  return `Couldn't ${todo}: ${(s.error_code && REASONS[s.error_code]) ?? "it was refused"}.`;
}
