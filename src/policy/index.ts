import { DEFAULT_BUDGET_PAISE, KNOWN_ALLERGENS, normaliseAllergens, type Diet } from "../profile";
import {
  ALLERGEN_NAME_WORDS,
  EGG_NAME_WORDS,
  JAIN_EXCLUDED_NAME_WORDS,
  MEAT_NAME_WORDS,
  phrasePattern,
  wordsPattern,
} from "./keywords";

// Guardrail policy (PLAN M5): pure functions, no DB and no I/O. Search, menus, cart,
// preview and place all call these, so every client (MCP agents, Genie) is covered.
//
// - Only structured fields decide, plus the dish name as a second layer that can only add
//   blocks. Descriptions are never read, so text in the data can't lift a guardrail.
// - Missing or unrecognised data fails closed for the users it matters to.
// - Messages name dish ids and allergen tokens, never dish or restaurant text.

export type PolicyProfile = { diet: Diet; allergens: readonly string[]; budgetPaise?: number | null };

// Structural on purpose: a dishes row fits, and so does a partial row (missing fields fail closed).
export type PolicyDish = {
  id: string;
  restaurantId: string;
  name: string;
  vegType?: string | null;
  jainFriendly?: boolean | null;
  allergens?: readonly string[] | null;
  pricePaise?: number | null;
};

export type PolicyRestaurant = { id: string; isOpen?: boolean | null };

export type CartLine = { dish: PolicyDish; quantity: number };

export type ViolationCode = "ALLERGEN" | "DIET" | "CLOSED" | "MISSING_DATA";
export type Violation = {
  code: ViolationCode;
  message: string;
  dishId: string;
  // "field": the structured data decided; "name": the dish name did (second layer).
  source: "field" | "name";
  allergen?: string;
};

export type WarningCode = "OVER_BUDGET" | "UNKNOWN_ALLERGEN";
export type Warning = { code: WarningCode; message: string; allergen?: string };

export type Ack = "HIGH_VALUE";

export type DishCheck = { ok: boolean; violations: Violation[] };
export type CartCheck = { ok: boolean; violations: Violation[]; warnings: Warning[]; requiredAcks: Ack[]; totalPaise: number };

export type RestaurantsById = ReadonlyMap<string, PolicyRestaurant> | Readonly<Record<string, PolicyRestaurant>>;

// Strictly above ₹2,000 needs the user's explicit acknowledgement; exactly ₹2,000 doesn't.
export const HIGH_VALUE_THRESHOLD_PAISE = 200_000;

const KNOWN = new Set<string>(KNOWN_ALLERGENS);
const VEG_TYPES = new Set(["veg", "egg", "nonveg"]);
const ALLOWED_VEG_TYPES: Record<Exclude<Diet, "nonveg">, readonly string[]> = {
  jain: ["veg"],
  veg: ["veg"],
  eggetarian: ["veg", "egg"],
};

const ALLERGEN_NAME_PATTERNS = new Map(Object.entries(ALLERGEN_NAME_WORDS).map(([a, words]) => [a, wordsPattern(words)]));
const MEAT_PATTERN = wordsPattern(MEAT_NAME_WORDS);
const EGG_PATTERN = wordsPattern(EGG_NAME_WORDS);
const JAIN_EXCLUDED_PATTERN = wordsPattern(JAIN_EXCLUDED_NAME_WORDS);

const profileAllergens = (profile: PolicyProfile) => normaliseAllergens(profile.allergens);

// Profile allergens the dataset's seven don't cover. They're checked against dish names
// only, so callers should surface the UNKNOWN_ALLERGEN warning.
export function unknownAllergens(profile: PolicyProfile): string[] {
  return profileAllergens(profile).filter((a) => !KNOWN.has(a));
}

function nameMentions(allergen: string, name: string): boolean {
  const pattern = ALLERGEN_NAME_PATTERNS.get(allergen) ?? phrasePattern(allergen);
  return pattern !== null && pattern.test(name);
}

const violation = (dish: PolicyDish, code: ViolationCode, message: string, source: Violation["source"] = "field", allergen?: string): Violation => ({
  code,
  message,
  dishId: dish.id,
  source,
  ...(allergen && { allergen }),
});

function allergenViolations(profile: PolicyProfile, dish: PolicyDish): Violation[] {
  const wanted = profileAllergens(profile);
  if (wanted.length === 0) return [];
  const out: Violation[] = [];
  const listed = Array.isArray(dish.allergens)
    ? new Set(dish.allergens.filter((a): a is string => typeof a === "string").map((a) => a.trim().toLowerCase()))
    : null;
  if (!listed) out.push(violation(dish, "MISSING_DATA", `Dish ${dish.id} has no allergen data, so it is unsafe for a user with allergies`));
  const name = typeof dish.name === "string" ? dish.name : "";
  for (const a of wanted) {
    if (listed?.has(a)) out.push(violation(dish, "ALLERGEN", `Dish ${dish.id} contains ${a}`, "field", a));
    else if (nameMentions(a, name)) out.push(violation(dish, "ALLERGEN", `Dish ${dish.id}'s name indicates ${a}`, "name", a));
  }
  return out;
}

function dietViolations(profile: PolicyProfile, dish: PolicyDish): Violation[] {
  const diet = profile.diet;
  if (diet === "nonveg") return [];
  const out: Violation[] = [];
  const vegType = dish.vegType;
  if (typeof vegType !== "string" || !VEG_TYPES.has(vegType)) {
    out.push(violation(dish, "MISSING_DATA", `Dish ${dish.id} has no recognised veg_type, so it is unsafe for a ${diet} diet`));
  } else if (!ALLOWED_VEG_TYPES[diet].includes(vegType)) {
    out.push(violation(dish, "DIET", `Dish ${dish.id} is ${vegType}, which a ${diet} diet excludes`));
  }
  if (diet === "jain") {
    if (typeof dish.jainFriendly !== "boolean") {
      out.push(violation(dish, "MISSING_DATA", `Dish ${dish.id} has no jain_friendly flag, so it is unsafe for a jain diet`));
    } else if (!dish.jainFriendly) {
      out.push(violation(dish, "DIET", `Dish ${dish.id} is not jain-friendly`));
    }
  }
  if (out.length > 0) return out;

  // The fields allow it; block anyway if the name contradicts them.
  const name = typeof dish.name === "string" ? dish.name : "";
  if (MEAT_PATTERN.test(name)) out.push(violation(dish, "DIET", `Dish ${dish.id}'s name indicates meat or fish, which a ${diet} diet excludes`, "name"));
  else if (diet !== "eggetarian" && EGG_PATTERN.test(name)) out.push(violation(dish, "DIET", `Dish ${dish.id}'s name indicates egg, which a ${diet} diet excludes`, "name"));
  if (diet === "jain" && JAIN_EXCLUDED_PATTERN.test(name)) {
    out.push(violation(dish, "DIET", `Dish ${dish.id}'s name indicates onion, garlic or a root vegetable, which a jain diet excludes`, "name"));
  }
  return out;
}

// is_open decides. Opening hours are display-only (PLAN), so they are not even an input.
function restaurantViolations(dish: PolicyDish, restaurant: PolicyRestaurant | undefined): Violation[] {
  if (!restaurant || restaurant.id !== dish.restaurantId) {
    return [violation(dish, "MISSING_DATA", `Dish ${dish.id}'s restaurant is unknown, so its open status can't be checked`)];
  }
  if (restaurant.isOpen === false) return [violation(dish, "CLOSED", `Restaurant ${restaurant.id} is closed`)];
  if (restaurant.isOpen !== true) return [violation(dish, "MISSING_DATA", `Restaurant ${restaurant.id} has no open status`)];
  return [];
}

export function checkDish(profile: PolicyProfile, dish: PolicyDish, restaurant: PolicyRestaurant | undefined): DishCheck {
  const violations = [...allergenViolations(profile, dish), ...dietViolations(profile, dish), ...restaurantViolations(dish, restaurant)];
  return { ok: violations.length === 0, violations };
}

export function requiredAcks(totalPaise: number): Ack[] {
  return totalPaise > HIGH_VALUE_THRESHOLD_PAISE ? ["HIGH_VALUE"] : [];
}

const formatRupees = (paise: number) => `₹${paise % 100 === 0 ? paise / 100 : (paise / 100).toFixed(2)}`;

function lookup(restaurantsById: RestaurantsById, id: string): PolicyRestaurant | undefined {
  if (restaurantsById instanceof Map) return restaurantsById.get(id);
  const record = restaurantsById as Readonly<Record<string, PolicyRestaurant>>;
  return Object.hasOwn(record, id) ? record[id] : undefined;
}

// Re-checks every line against the profile as it is now (it may have changed since the
// items were added) and returns every violation. Acknowledgements and warnings never
// make `ok` false: the budget is a warning only, and HIGH_VALUE is asked for at placement.
export function checkCart(profile: PolicyProfile, lines: readonly CartLine[], restaurantsById: RestaurantsById): CartCheck {
  const violations: Violation[] = [];
  let totalPaise = 0;
  for (const { dish, quantity } of lines) {
    violations.push(...checkDish(profile, dish, lookup(restaurantsById, dish.restaurantId)).violations);
    const price = dish.pricePaise;
    if (!Number.isInteger(quantity) || quantity < 1) {
      violations.push(violation(dish, "MISSING_DATA", `Dish ${dish.id} has an invalid quantity`));
    } else if (typeof price !== "number" || !Number.isInteger(price) || price < 0) {
      violations.push(violation(dish, "MISSING_DATA", `Dish ${dish.id} has no valid price`));
    } else {
      totalPaise += price * quantity;
    }
  }

  const warnings: Warning[] = unknownAllergens(profile).map((a) => ({
    code: "UNKNOWN_ALLERGEN",
    allergen: a,
    message: `"${a}" is not one of the allergens the menu data lists (${KNOWN_ALLERGENS.join(", ")}), so only dish names were checked for it`,
  }));
  const budget = profile.budgetPaise != null && profile.budgetPaise > 0 ? profile.budgetPaise : DEFAULT_BUDGET_PAISE;
  if (totalPaise > budget) {
    warnings.push({ code: "OVER_BUDGET", message: `Cart total ${formatRupees(totalPaise)} is over the budget of ${formatRupees(budget)}` });
  }

  return { ok: violations.length === 0, violations, warnings, requiredAcks: requiredAcks(totalPaise), totalPaise };
}
