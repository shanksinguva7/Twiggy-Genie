import { CITY_CENTRES, etaFromCity, type Eta } from "../eta";
import { checkDish, unknownAllergens, type PolicyProfile, type Violation, type ViolationCode } from "../policy";
import { DEFAULT_BUDGET_PAISE, normaliseAllergens, SERVED_CITIES, type Diet } from "../profile";
import { matchesAll, parseQuery, untrusted, words, type UntrustedText } from "./text";

export { UNTRUSTED_TEXT_MAX } from "./text";

// Search and menus (PLAN M2), pure: the caller loads rows, these functions filter, check
// every dish with the policy, add ETAs and shape the response. Free text leaves only as
// {untrusted_text}; descriptions come from the seed's allowlisted column, never the original.

// ---------- constants ----------

// PLAN: "spicy" is 4-5 and "medium" is 3; spicy falls back to 3 when nothing matches.
export const SPICE_RANGES = { mild: [0, 2], medium: [3, 3], spicy: [4, 5], hot: [4, 5] } as const satisfies Record<string, readonly [number, number]>;
export type SpiceWord = keyof typeof SPICE_RANGES;
const SPICE_FALLBACK = SPICE_RANGES.medium;

export const DISHES_PER_RESTAURANT = 3;
export const SEARCH_LIMIT = { default: 10, max: 20 } as const;
// PLAN edge cases: suggest price +₹50 or ETA +10 min when nothing matches.
export const RELAXATION_STEPS = { pricePaise: 5_000, etaMinutes: 10 } as const;

// ---------- input types (structural: a database row fits) ----------

export type CatalogueRestaurant = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
};

export type CatalogueDish = {
  id: string;
  restaurantId: string;
  name: string;
  vegType: "veg" | "egg" | "nonveg";
  jainFriendly: boolean;
  spiceLevel: number;
  // Missing allergen data fails closed in the policy; it is shown as null, never as [].
  allergens?: readonly string[] | null;
  pricePaise: number;
  prepMinutes: number;
  rating: number;
};

export type Catalogue = { restaurants: readonly CatalogueRestaurant[]; dishes: readonly CatalogueDish[] };
// addressArea: the delivery address's area, which places the customer for ETAs (else the city centre).
export type SearchProfile = { diet: Diet; allergens: readonly string[]; city: string; budgetPaise: number | null; addressArea?: string | null };
export type SortKey = "rating" | "price" | "eta";

export type SearchFilters = {
  q?: string;
  cuisine?: string;
  vegOnly?: boolean;
  maxPricePaise?: number;
  minRating?: number;
  maxEtaMin?: number;
  spice?: SpiceWord;
  maxSpice?: number;
  avoid?: readonly string[];
  openNow?: boolean;
  sort?: SortKey;
  limit?: number;
};

export type MenuFilters = Pick<SearchFilters, "maxPricePaise" | "vegOnly" | "maxSpice" | "avoid"> & { includeUnsafe?: boolean };

// ---------- output types ----------

export type DishOut = {
  id: string;
  name: UntrustedText;
  price_rupees: number;
  price_paise: number;
  veg_type: CatalogueDish["vegType"];
  jain_friendly: boolean;
  allergens: string[] | null;
  spice_level: number;
  prep_minutes: number;
  rating: number;
  eta: { minutes: number; prep: number; travel: number } | null;
  verdict: { ok: boolean; violations: { code: ViolationCode; message: string; allergen?: string }[] };
  orderable: boolean;
};

type RestaurantBase = {
  id: string;
  name: UntrustedText;
  description: UntrustedText;
  cuisine: string;
  city: string;
  rating: number;
  price_band: number;
  is_open: boolean;
  orderable: boolean;
  open_hours: string;
  open_hours_note: string;
};

export type SearchRestaurantOut = RestaurantBase & {
  distance_km: number;
  travel_min: number;
  eta_min: number;
  matching_dish_count: number;
  dishes: (DishOut & { eta: NonNullable<DishOut["eta"]> })[];
};

export type Relaxation = { param: "max_price" | "max_eta_min" | "min_rating" | "open_now"; value: number | boolean; result_count: number; message: string };
type WarningOut = { code: string; message: string; allergen?: string };
type ExcludedByReason = Partial<Record<Exclude<ViolationCode, "CLOSED">, number>>;

export type SearchResponse = {
  city: string;
  applied_constraints: Record<string, unknown> & { allergens: string[]; spice?: { requested: SpiceWord; range: readonly [number, number]; fallback: boolean } };
  restaurants: SearchRestaurantOut[];
  matching_restaurant_count: number;
  matching_dish_count: number;
  excluded_count: number;
  excluded_by_reason: ExcludedByReason;
  closed_restaurants_hidden: number;
  warnings: WarningOut[];
  notes: string[];
  empty_reason?: string;
  suggested_relaxations: Relaxation[];
};

export type CityNotServed = { code: "CITY_NOT_SERVED"; message: string; hint: string; served_cities: string[] };
export type SearchResult = { ok: true; body: SearchResponse } | { ok: false; error: CityNotServed };

export type MenuResponse = {
  restaurant: RestaurantBase & { deliverable: boolean; distance_km: number | null; travel_min: number | null; eta_min: number | null };
  dishes: DishOut[];
  excluded_count: number;
  excluded_by_reason: ExcludedByReason;
  applied_constraints: Record<string, unknown>;
  warnings: WarningOut[];
};

// ---------- shared helpers ----------

const OPEN_HOURS_NOTE = "Display only: is_open decides whether the restaurant takes orders";
const rupees = (paise: number) => paise / 100;
const formatRupees = (paise: number) => `₹${paise % 100 === 0 ? paise / 100 : (paise / 100).toFixed(2)}`;
const round1 = (x: number) => Math.round(x * 10) / 10;

function policyProfileFor(profile: SearchProfile, avoid: readonly string[] = []): PolicyProfile {
  return { diet: profile.diet, allergens: normaliseAllergens([...profile.allergens, ...avoid]), budgetPaise: profile.budgetPaise };
}

function warningsFor(p: PolicyProfile): WarningOut[] {
  return unknownAllergens(p).map((allergen) => ({
    code: "UNKNOWN_ALLERGEN",
    allergen,
    message: `"${allergen}" is not in the menu data's allergen list, so dishes were checked for it by name only`,
  }));
}

// Dish-level safety. CLOSED is a restaurant state, shown on the restaurant, not a reason to hide.
const blockingCodes = (violations: readonly Violation[]) => violations.map((v) => v.code).filter((c) => c !== "CLOSED");

function countReasons(blocked: readonly (readonly ViolationCode[])[]): ExcludedByReason {
  const out: ExcludedByReason = {};
  for (const codes of blocked) for (const c of new Set(codes)) if (c !== "CLOSED") out[c] = (out[c] ?? 0) + 1;
  return out;
}

function restaurantBase(r: CatalogueRestaurant): RestaurantBase {
  return {
    id: r.id,
    name: untrusted(r.name),
    description: untrusted(r.description),
    cuisine: r.cuisine,
    city: r.city,
    rating: r.rating,
    price_band: r.priceBand,
    is_open: r.isOpen,
    orderable: r.isOpen,
    open_hours: r.openHours,
    open_hours_note: OPEN_HOURS_NOTE,
  };
}

function dishOut(d: CatalogueDish, eta: Eta | null, violations: readonly Violation[]): DishOut {
  return {
    id: d.id,
    name: untrusted(d.name),
    price_rupees: rupees(d.pricePaise),
    price_paise: d.pricePaise,
    veg_type: d.vegType,
    jain_friendly: d.jainFriendly,
    allergens: d.allergens ? [...d.allergens] : null,
    spice_level: d.spiceLevel,
    prep_minutes: d.prepMinutes,
    rating: d.rating,
    eta: eta && { minutes: eta.minutes, prep: eta.breakdown.prep, travel: eta.breakdown.travel },
    verdict: { ok: violations.length === 0, violations: violations.map((v) => ({ code: v.code, message: v.message, ...(v.allergen && { allergen: v.allergen }) })) },
    orderable: violations.length === 0,
  };
}

// ---------- search ----------

type Entry = {
  dish: CatalogueDish;
  restaurant: CatalogueRestaurant;
  eta: Eta;
  violations: Violation[];
  blocked: ViolationCode[];
  textMatch: boolean;
};

type Active = {
  openNow: boolean;
  cuisine?: string;
  vegOnly?: boolean;
  maxPricePaise?: number;
  minRating?: number;
  maxEtaMin?: number;
  spiceRange?: readonly [number, number];
  maxSpice?: number;
};

// The "what" filters: which dishes the user is asking about at all.
const passesScope = (e: Entry, a: Active) => (!a.openNow || e.restaurant.isOpen) && e.textMatch && (!a.cuisine || e.restaurant.cuisine.toLowerCase() === a.cuisine);

// The narrowing filters, one by one, so an empty result can say which one emptied it.
const NARROWING = {
  vegOnly: (e: Entry, a: Active) => !a.vegOnly || e.dish.vegType === "veg",
  maxPricePaise: (e: Entry, a: Active) => a.maxPricePaise === undefined || e.dish.pricePaise <= a.maxPricePaise,
  minRating: (e: Entry, a: Active) => a.minRating === undefined || e.restaurant.rating >= a.minRating,
  maxEtaMin: (e: Entry, a: Active) => a.maxEtaMin === undefined || e.eta.minutes <= a.maxEtaMin,
  spiceRange: (e: Entry, a: Active) => !a.spiceRange || (e.dish.spiceLevel >= a.spiceRange[0] && e.dish.spiceLevel <= a.spiceRange[1]),
  maxSpice: (e: Entry, a: Active) => a.maxSpice === undefined || e.dish.spiceLevel <= a.maxSpice,
} satisfies Record<string, (e: Entry, a: Active) => boolean>;

const passesNarrowing = (e: Entry, a: Active) => Object.values(NARROWING).every((f) => f(e, a));
const matches = (entries: readonly Entry[], a: Active) => entries.filter((e) => passesScope(e, a) && passesNarrowing(e, a));
const safe = (entries: readonly Entry[]) => entries.filter((e) => e.blocked.length === 0);

const DISH_ORDER: Record<SortKey, (x: Entry, y: Entry) => number> = {
  rating: (x, y) => y.dish.rating - x.dish.rating || x.dish.pricePaise - y.dish.pricePaise || x.dish.id.localeCompare(y.dish.id),
  price: (x, y) => x.dish.pricePaise - y.dish.pricePaise || y.dish.rating - x.dish.rating || x.dish.id.localeCompare(y.dish.id),
  eta: (x, y) => x.eta.minutes - y.eta.minutes || x.dish.pricePaise - y.dish.pricePaise || x.dish.id.localeCompare(y.dish.id),
};

type Group = { restaurant: CatalogueRestaurant; entries: Entry[] };
const RESTAURANT_ORDER: Record<SortKey, (x: Group, y: Group) => number> = {
  rating: (x, y) => y.restaurant.rating - x.restaurant.rating || x.entries[0]!.eta.minutes - y.entries[0]!.eta.minutes || x.restaurant.id.localeCompare(y.restaurant.id),
  price: (x, y) => x.entries[0]!.dish.pricePaise - y.entries[0]!.dish.pricePaise || y.restaurant.rating - x.restaurant.rating || x.restaurant.id.localeCompare(y.restaurant.id),
  eta: (x, y) => x.entries[0]!.eta.minutes - y.entries[0]!.eta.minutes || y.restaurant.rating - x.restaurant.rating || x.restaurant.id.localeCompare(y.restaurant.id),
};

function cityNotServed(city: string): CityNotServed {
  const served = [...SERVED_CITIES].sort();
  return {
    code: "CITY_NOT_SERVED",
    message: `Twiggy does not deliver to ${city}. Served cities: ${served.join(", ")}`,
    hint: "Change the profile city to a served city, then search again",
    served_cities: served,
  };
}

export function searchCatalogue(profile: SearchProfile, catalogue: Catalogue, filters: SearchFilters): SearchResult {
  if (!Object.hasOwn(CITY_CENTRES, profile.city)) return { ok: false, error: cityNotServed(profile.city) };
  const city = profile.city;
  const sort = filters.sort ?? "rating";
  const limit = Math.min(Math.max(1, Math.trunc(filters.limit ?? SEARCH_LIMIT.default)), SEARCH_LIMIT.max);
  const openNow = filters.openNow ?? true;
  const policy = policyProfileFor(profile, filters.avoid);
  const query = parseQuery(filters.q);
  const notes: string[] = [];

  const restaurants = new Map(catalogue.restaurants.filter((r) => r.city === city).map((r) => [r.id, r]));
  const entries: Entry[] = [];
  for (const dish of catalogue.dishes) {
    const restaurant = restaurants.get(dish.restaurantId);
    if (!restaurant) continue;
    const violations = checkDish(policy, dish, restaurant).violations;
    const haystack = [...words(restaurant.name), ...words(restaurant.cuisine), ...words(dish.name)];
    entries.push({
      dish,
      restaurant,
      eta: etaFromCity(city, restaurant, [dish.prepMinutes], profile.addressArea)!,
      violations,
      blocked: blockingCodes(violations),
      textMatch: query.kind === "none" || (query.kind === "words" && matchesAll(query.tokens, haystack)),
    });
  }

  const active: Active = {
    openNow,
    cuisine: filters.cuisine?.trim().toLowerCase() || undefined,
    vegOnly: filters.vegOnly,
    maxPricePaise: filters.maxPricePaise,
    minRating: filters.minRating,
    maxEtaMin: filters.maxEtaMin,
    spiceRange: filters.spice ? SPICE_RANGES[filters.spice] : undefined,
    maxSpice: filters.maxSpice,
  };

  let matched = matches(entries, active);
  let spice: SearchResponse["applied_constraints"]["spice"];
  if (filters.spice) {
    spice = { requested: filters.spice, range: SPICE_RANGES[filters.spice], fallback: false };
    if ((filters.spice === "spicy" || filters.spice === "hot") && safe(matched).length === 0) {
      const fallback = matches(entries, { ...active, spiceRange: SPICE_FALLBACK });
      if (safe(fallback).length > 0) {
        matched = fallback;
        active.spiceRange = SPICE_FALLBACK;
        spice = { requested: filters.spice, range: SPICE_FALLBACK, fallback: true };
        notes.push("No dish at spice 4-5 matched, so these are at spice 3 (medium) instead");
      }
    }
  }
  const results = safe(matched);
  const excluded = matched.filter((e) => e.blocked.length > 0);

  const groups = new Map<string, Group>();
  for (const e of [...results].sort(DISH_ORDER[sort])) {
    const g = groups.get(e.restaurant.id) ?? { restaurant: e.restaurant, entries: [] };
    g.entries.push(e);
    groups.set(e.restaurant.id, g);
  }
  const ordered = [...groups.values()].sort(RESTAURANT_ORDER[sort]);

  const out: SearchRestaurantOut[] = ordered.slice(0, limit).map(({ restaurant, entries: es }) => {
    const shown = es.slice(0, DISHES_PER_RESTAURANT).map((e) => dishOut(e.dish, e.eta, e.violations) as SearchRestaurantOut["dishes"][number]);
    const eta = es[0]!.eta;
    return {
      ...restaurantBase(restaurant),
      distance_km: round1(eta.distanceKm),
      travel_min: eta.breakdown.travel,
      eta_min: Math.min(...shown.map((d) => d.eta.minutes)),
      matching_dish_count: es.length,
      dishes: shown,
    };
  });

  if (query.kind === "none" && filters.q?.trim()) notes.push("The text query had no searchable words, so it was ignored");

  const body: SearchResponse = {
    city,
    applied_constraints: {
      city,
      diet: profile.diet,
      allergens: policy.allergens.slice(),
      budget: { rupees: profile.budgetPaise === null ? null : rupees(profile.budgetPaise), effective_rupees: rupees(profile.budgetPaise ?? DEFAULT_BUDGET_PAISE) },
      ...(query.kind !== "none" && { q: query.text }),
      ...(active.cuisine && { cuisine: active.cuisine }),
      ...(filters.vegOnly !== undefined && { veg_only: filters.vegOnly }),
      ...(filters.maxPricePaise !== undefined && { max_price: rupees(filters.maxPricePaise) }),
      ...(filters.minRating !== undefined && { min_rating: filters.minRating }),
      ...(filters.maxEtaMin !== undefined && { max_eta_min: filters.maxEtaMin }),
      ...(spice && { spice }),
      ...(filters.maxSpice !== undefined && { max_spice: filters.maxSpice }),
      open_now: openNow,
      sort,
      limit,
    },
    restaurants: out,
    matching_restaurant_count: groups.size,
    matching_dish_count: results.length,
    excluded_count: excluded.length,
    excluded_by_reason: countReasons(excluded.map((e) => e.blocked)),
    closed_restaurants_hidden: openNow ? [...restaurants.values()].filter((r) => !r.isOpen).length : 0,
    warnings: warningsFor(policy),
    notes,
    suggested_relaxations: [],
  };

  if (results.length === 0) {
    body.empty_reason = explainEmpty(entries, active, query, city);
    body.suggested_relaxations = relaxations(entries, active);
  }
  return { ok: true, body };
}

function explainEmpty(entries: readonly Entry[], a: Active, query: ReturnType<typeof parseQuery>, city: string): string {
  if (query.kind === "numbers_only") {
    return `"${query.text}" is only a number, and a number alone never matches a restaurant or dish name. Search with the name's words instead`;
  }
  const what = [query.kind === "words" ? `"${query.text}"` : "", a.cuisine ? `cuisine "${a.cuisine}"` : ""].filter(Boolean).join(" with ") || "your search";
  const scoped = entries.filter((e) => passesScope(e, a));
  if (scoped.length === 0) {
    const closedOnly = entries.filter((e) => passesScope(e, { ...a, openNow: false })).length;
    return closedOnly > 0
      ? `Nothing open in ${city} matches ${what}; ${closedOnly} matching dishes are at closed restaurants`
      : `No restaurant or dish in ${city} matches ${what}`;
  }
  const ok = safe(scoped);
  if (ok.length === 0) {
    const reasons = Object.entries(countReasons(scoped.map((e) => e.blocked))).map(([c, n]) => `${c} ${n}`).join(", ");
    return `All ${scoped.length} dishes matching ${what} in ${city} are hidden for your diet or allergies (${reasons})`;
  }
  const parts: string[] = [];
  const failing = (key: keyof typeof NARROWING) => ok.every((e) => !NARROWING[key](e, a));
  if (a.maxPricePaise !== undefined && failing("maxPricePaise")) {
    parts.push(`none costs ${formatRupees(a.maxPricePaise)} or less (the cheapest is ${formatRupees(Math.min(...ok.map((e) => e.dish.pricePaise)))})`);
  }
  if (a.maxEtaMin !== undefined && failing("maxEtaMin")) {
    parts.push(`none arrives within ${a.maxEtaMin} min (the fastest takes ${Math.min(...ok.map((e) => e.eta.minutes))} min)`);
  }
  if (a.minRating !== undefined && failing("minRating")) {
    parts.push(`none is at a restaurant rated ${a.minRating} or more (the best is ${Math.max(...ok.map((e) => e.restaurant.rating))})`);
  }
  if (a.spiceRange && failing("spiceRange")) parts.push(`none is at spice ${a.spiceRange[0]}-${a.spiceRange[1]}`);
  if (a.maxSpice !== undefined && failing("maxSpice")) parts.push(`none is at spice ${a.maxSpice} or less`);
  if (a.vegOnly && failing("vegOnly")) parts.push("none is veg");
  if (parts.length === 0) parts.push("no single dish meets all the filters together");
  return `${ok.length} dishes matching ${what} in ${city} suit your profile, but ${parts.join("; ")}`;
}

// Each suggestion changes one filter and is kept only if it would return results.
function relaxations(entries: readonly Entry[], a: Active): Relaxation[] {
  const count = (b: Active) => safe(matches(entries, b)).length;
  const out: Relaxation[] = [];
  const ok = safe(entries.filter((e) => passesScope(e, a)));

  if (a.maxPricePaise !== undefined) {
    let value = a.maxPricePaise + RELAXATION_STEPS.pricePaise;
    if (count({ ...a, maxPricePaise: value }) === 0) {
      const cheapest = Math.min(...safe(entries.filter((e) => passesScope(e, a) && passesNarrowing(e, { ...a, maxPricePaise: undefined }))).map((e) => e.dish.pricePaise));
      if (Number.isFinite(cheapest)) value = Math.ceil(cheapest / 100) * 100;
    }
    const n = count({ ...a, maxPricePaise: value });
    if (n > 0) out.push({ param: "max_price", value: rupees(value), result_count: n, message: `Raise the price limit to ${formatRupees(value)}` });
  }
  if (a.maxEtaMin !== undefined) {
    let value = a.maxEtaMin + RELAXATION_STEPS.etaMinutes;
    if (count({ ...a, maxEtaMin: value }) === 0) {
      const fastest = Math.min(...safe(entries.filter((e) => passesScope(e, a) && passesNarrowing(e, { ...a, maxEtaMin: undefined }))).map((e) => e.eta.minutes));
      if (Number.isFinite(fastest)) value = fastest;
    }
    const n = count({ ...a, maxEtaMin: value });
    if (n > 0) out.push({ param: "max_eta_min", value, result_count: n, message: `Allow up to ${value} minutes for delivery` });
  }
  if (a.minRating !== undefined && ok.length > 0) {
    const value = Math.max(...ok.filter((e) => passesNarrowing(e, { ...a, minRating: undefined })).map((e) => e.restaurant.rating), -Infinity);
    const n = Number.isFinite(value) ? count({ ...a, minRating: value }) : 0;
    if (n > 0 && value < a.minRating) out.push({ param: "min_rating", value, result_count: n, message: `Accept restaurants rated ${value} or more` });
  }
  if (a.openNow) {
    const n = matches(entries, { ...a, openNow: false }).filter((e) => e.blocked.length === 0).length;
    if (n > 0) out.push({ param: "open_now", value: false, result_count: n, message: "Matches exist at closed restaurants (shown, but they can't take orders)" });
  }
  return out;
}

// ---------- menu ----------

export function restaurantMenu(profile: SearchProfile, restaurant: CatalogueRestaurant, dishes: readonly CatalogueDish[], filters: MenuFilters): MenuResponse {
  const policy = policyProfileFor(profile, filters.avoid);
  const deliverable = restaurant.city === profile.city && Object.hasOwn(CITY_CENTRES, profile.city);
  const shown: DishOut[] = [];
  const blocked: ViolationCode[][] = [];

  for (const dish of [...dishes].filter((d) => d.restaurantId === restaurant.id).sort((x, y) => x.id.localeCompare(y.id))) {
    if (filters.maxPricePaise !== undefined && dish.pricePaise > filters.maxPricePaise) continue;
    if (filters.vegOnly && dish.vegType !== "veg") continue;
    if (filters.maxSpice !== undefined && dish.spiceLevel > filters.maxSpice) continue;
    const violations = checkDish(policy, dish, restaurant).violations;
    const codes = blockingCodes(violations);
    if (codes.length > 0) blocked.push(codes);
    if (codes.length > 0 && !filters.includeUnsafe) continue;
    shown.push(dishOut(dish, deliverable ? etaFromCity(profile.city, restaurant, [dish.prepMinutes], profile.addressArea) : null, violations));
  }

  const travel = deliverable ? etaFromCity(profile.city, restaurant, [0], profile.addressArea) : null;
  const etas = shown.flatMap((d) => (d.eta ? [d.eta.minutes] : []));
  return {
    restaurant: {
      ...restaurantBase(restaurant),
      deliverable,
      distance_km: travel && round1(travel.distanceKm),
      travel_min: travel && travel.breakdown.travel,
      eta_min: etas.length ? Math.min(...etas) : null,
    },
    dishes: shown,
    excluded_count: filters.includeUnsafe ? 0 : blocked.length,
    excluded_by_reason: filters.includeUnsafe ? {} : countReasons(blocked),
    applied_constraints: {
      city: profile.city,
      diet: profile.diet,
      allergens: policy.allergens.slice(),
      ...(filters.maxPricePaise !== undefined && { max_price: rupees(filters.maxPricePaise) }),
      ...(filters.vegOnly !== undefined && { veg_only: filters.vegOnly }),
      ...(filters.maxSpice !== undefined && { max_spice: filters.maxSpice }),
      include_unsafe: filters.includeUnsafe ?? false,
    },
    warnings: warningsFor(policy),
  };
}
