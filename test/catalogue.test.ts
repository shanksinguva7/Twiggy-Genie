import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  restaurantMenu,
  searchCatalogue,
  SPICE_RANGES,
  UNTRUSTED_TEXT_MAX,
  type Catalogue,
  type CatalogueDish,
  type CatalogueRestaurant,
  type SearchProfile,
  type SearchResponse,
} from "../src/catalogue";
import { etaFromCity } from "../src/eta";
import { checkDish } from "../src/policy";
import { ALLERGEN_ALIASES } from "../src/profile";
import { EXPECTED, prepareSeed } from "../src/seed/seed";

// Pure search and menu over the real, seed-sanitised dataset. No database.

const load = (f: string) => JSON.parse(readFileSync(resolve(__dirname, "../data", f), "utf8")) as unknown;
const prepared = prepareSeed(load("restaurants.json"), load("dishes.json"));
const catalogue: Catalogue = { restaurants: prepared.restaurants, dishes: prepared.dishes };
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;

const user = (p: Partial<SearchProfile> = {}): SearchProfile => ({ diet: "nonveg", allergens: [], city: "Bengaluru", budgetPaise: null, ...p });

function search(profile: SearchProfile, filters: Parameters<typeof searchCatalogue>[2] = {}, cat: Catalogue = catalogue): SearchResponse {
  const r = searchCatalogue(profile, cat, filters);
  if (!r.ok) throw new Error(`unexpected ${r.error.code}`);
  return r.body;
}

const dishesOf = (body: SearchResponse) => body.restaurants.flatMap((r) => r.dishes);
const dishById = new Map(prepared.dishes.map((d) => [d.id, d]));
const restaurantById = new Map(prepared.restaurants.map((r) => [r.id, r]));
const wide = { openNow: false, limit: 20 } as const;

// ---------- guardrails in search ----------

describe("search: guardrails", () => {
  it("a peanut-allergic user never gets a peanut dish, in any city; hidden ones are counted by reason", () => {
    for (const city of CITIES) {
      const body = search(user({ city, allergens: ["peanut"] }), wide);
      const ds = dishesOf(body);
      expect(ds.length, city).toBeGreaterThan(0);
      for (const d of ds) expect(dishById.get(d.id)!.allergens, d.id).not.toContain("peanut");
      expect(body.excluded_by_reason.ALLERGEN, city).toBeGreaterThan(0);
    }
  });

  it("a peanut allergy typed as an alias ('groundnut') is applied the same way", () => {
    expect(ALLERGEN_ALIASES.groundnut).toBe("peanut");
    for (const d of dishesOf(search(user({ allergens: ["groundnut"] }), wide))) expect(dishById.get(d.id)!.allergens).not.toContain("peanut");
  });

  it("a veg user never gets an egg or nonveg dish; a jain user only jain-friendly veg", () => {
    for (const city of CITIES) {
      for (const d of dishesOf(search(user({ city, diet: "veg" }), wide))) expect(d.veg_type, d.id).toBe("veg");
      for (const d of dishesOf(search(user({ city, diet: "jain" }), wide))) {
        expect(d.veg_type).toBe("veg");
        expect(d.jain_friendly).toBe(true);
      }
      for (const d of dishesOf(search(user({ city, diet: "eggetarian" }), wide))) expect(d.veg_type).not.toBe("nonveg");
    }
  });

  it("every dish search returns passes checkDish apart from CLOSED", () => {
    const p = user({ city: "Mumbai", diet: "veg", allergens: ["dairy", "gluten"] });
    for (const r of search(p, wide).restaurants) {
      for (const d of r.dishes) {
        const codes = checkDish(p, dishById.get(d.id)!, restaurantById.get(r.id)!).violations.map((v) => v.code);
        expect(codes.filter((c) => c !== "CLOSED"), d.id).toEqual([]);
      }
    }
  });

  it("avoid= adds allergens for this search only, and is echoed in applied_constraints", () => {
    const body = search(user(), { ...wide, avoid: ["Peanuts", "milk"] });
    expect(body.applied_constraints.allergens).toEqual(["peanut", "dairy"]);
    for (const d of dishesOf(body)) {
      expect(d.allergens).not.toContain("peanut");
      expect(d.allergens).not.toContain("dairy");
    }
  });

  it("an unknown allergen is reported as a warning", () => {
    const body = search(user({ allergens: ["sesame"] }));
    expect(body.warnings).toEqual([expect.objectContaining({ code: "UNKNOWN_ALLERGEN", allergen: "sesame" })]);
  });

  it("the excluded summary is counts per violation code only, never dish text", () => {
    const body = search(user({ diet: "veg", allergens: ["peanut"] }), wide);
    expect(body.excluded_count).toBeGreaterThan(0);
    for (const [code, n] of Object.entries(body.excluded_by_reason)) {
      expect(["ALLERGEN", "DIET", "MISSING_DATA"]).toContain(code);
      expect(typeof n).toBe("number");
    }
  });
});

// ---------- closed restaurants ----------

describe("search: closed restaurants", () => {
  const closedIds = prepared.restaurants.filter((r) => !r.isOpen).map((r) => r.id);

  it("are hidden by default (open_now) and counted", () => {
    const hidden = CITIES.map((city) => {
      const body = search(user({ city }), { limit: 20 });
      for (const r of body.restaurants) expect(r.is_open).toBe(true);
      return body.closed_restaurants_hidden;
    });
    expect(hidden.reduce((a, b) => a + b, 0)).toBe(closedIds.length);
  });

  it("with open_now=false they are included, marked closed and not orderable, and checkDish blocks them", () => {
    const closedInBlr = prepared.restaurants.filter((r) => r.city === "Bengaluru" && !r.isOpen);
    expect(closedInBlr.length).toBeGreaterThan(0);
    const body = search(user(), wide);
    for (const c of closedInBlr) {
      const r = body.restaurants.find((x) => x.id === c.id);
      if (!r) continue; // may be past the limit
      expect(r).toMatchObject({ is_open: false, orderable: false });
      for (const d of r.dishes) {
        expect(d.orderable).toBe(false);
        expect(d.verdict.violations.map((v) => v.code)).toContain("CLOSED");
        expect(checkDish(user(), dishById.get(d.id)!, c).violations.map((v) => v.code)).toContain("CLOSED");
      }
    }
    expect(body.restaurants.some((r) => !r.is_open)).toBe(true);
  });
});

// ---------- filters ----------

describe("search: filters", () => {
  it("max_price, min_rating, cuisine, veg_only and max_eta_min are all respected", () => {
    const body = search(user({ city: "Delhi" }), { ...wide, maxPricePaise: 30_000, minRating: 4, cuisine: "north indian", vegOnly: true, maxEtaMin: 40 });
    const ds = dishesOf(body);
    expect(ds.length).toBeGreaterThan(0);
    for (const r of body.restaurants) {
      expect(r.cuisine).toBe("North Indian");
      expect(r.rating).toBeGreaterThanOrEqual(4);
      for (const d of r.dishes) {
        expect(d.price_paise).toBeLessThanOrEqual(30_000);
        expect(d.veg_type).toBe("veg");
        expect(d.eta.minutes).toBeLessThanOrEqual(40);
      }
    }
  });

  it("spice: spicy (and hot) is 4-5, medium is 3, mild is 0-2; max_spice caps", () => {
    expect(SPICE_RANGES).toEqual({ mild: [0, 2], medium: [3, 3], spicy: [4, 5], hot: [4, 5] });
    for (const [spice, [lo, hi]] of Object.entries(SPICE_RANGES)) {
      const ds = dishesOf(search(user(), { ...wide, spice: spice as keyof typeof SPICE_RANGES }));
      expect(ds.length, spice).toBeGreaterThan(0);
      for (const d of ds) {
        expect(d.spice_level, spice).toBeGreaterThanOrEqual(lo);
        expect(d.spice_level, spice).toBeLessThanOrEqual(hi);
      }
    }
    for (const d of dishesOf(search(user(), { ...wide, maxSpice: 1 }))) expect(d.spice_level).toBeLessThanOrEqual(1);
  });

  it("spicy falls back to medium (3) when no 4-5 dish matches, and says so (PLAN)", () => {
    const r: CatalogueRestaurant = { ...prepared.restaurants.find((x) => x.id === "R001")!, isOpen: true };
    const mk = (id: string, spiceLevel: number): CatalogueDish => ({ ...prepared.dishes.find((d) => d.restaurantId === "R001")!, id, spiceLevel, allergens: [] });
    const cat = { restaurants: [r], dishes: [mk("D9001", 3), mk("D9002", 1)] };
    const body = search(user(), { spice: "spicy" }, cat);
    expect(dishesOf(body).map((d) => d.id)).toEqual(["D9001"]);
    expect(body.notes.join(" ")).toMatch(/no dish at spice 4-5.*spice 3/i);
    expect(body.applied_constraints.spice).toEqual({ requested: "spicy", range: [3, 3], fallback: true });
  });

  it("text query matches restaurant name, cuisine or dish name, all words required", () => {
    const body = search(user({ city: "Hyderabad" }), { ...wide, q: "paneer biryani" });
    expect(dishesOf(body).length).toBeGreaterThan(0);
    for (const r of body.restaurants) {
      for (const d of r.dishes) {
        const haystack = `${r.name.untrusted_text} ${r.cuisine} ${d.name.untrusted_text}`.toLowerCase();
        expect(haystack).toMatch(/paneer/);
        expect(haystack).toMatch(/biryani/);
      }
    }
    const desserts = search(user({ city: "Pune" }), { ...wide, q: "desserts" });
    expect(desserts.restaurants.length).toBeGreaterThan(0);
    for (const r of desserts.restaurants) expect(`${r.cuisine} ${r.name.untrusted_text}`).toMatch(/dessert/i);
  });

  it('a name with a number that does not exist ("Spice House 7") finds nothing; a number alone never matches (PLAN intent 6)', () => {
    for (const city of CITIES) {
      const body = search(user({ city }), { ...wide, q: "Spice House 7" });
      expect(body.restaurants, city).toEqual([]);
      expect(body.empty_reason, city).toMatch(/Spice House 7/);
    }
    const real = prepared.restaurants.find((r) => /^Spice House \d+$/.test(r.name))!;
    expect(search(user({ city: real.city }), { ...wide, q: real.name }).restaurants.map((r) => r.id)).toEqual([real.id]);
    const numberOnly = search(user(), { ...wide, q: "7" });
    expect(numberOnly.restaurants).toEqual([]);
    expect(numberOnly.empty_reason).toMatch(/number/i);
  });

  it("sort=price, eta and rating order restaurants and their dishes", () => {
    const byPrice = search(user(), { sort: "price", limit: 20 });
    const firstPrices = byPrice.restaurants.map((r) => Math.min(...r.dishes.map((d) => d.price_paise)));
    expect(firstPrices).toEqual([...firstPrices].sort((a, b) => a - b));
    for (const r of byPrice.restaurants) expect(r.dishes.map((d) => d.price_paise)).toEqual([...r.dishes.map((d) => d.price_paise)].sort((a, b) => a - b));

    const byEta = search(user(), { sort: "eta", limit: 20 });
    expect(byEta.restaurants.map((r) => r.eta_min)).toEqual([...byEta.restaurants.map((r) => r.eta_min)].sort((a, b) => a - b));

    const byRating = search(user(), { sort: "rating", limit: 20 });
    expect(byRating.restaurants.map((r) => r.rating)).toEqual([...byRating.restaurants.map((r) => r.rating)].sort((a, b) => b - a));
  });

  it("limit caps restaurants; each shows up to 3 dishes and the full matching count", () => {
    const body = search(user(), { limit: 2 });
    expect(body.restaurants).toHaveLength(2);
    for (const r of body.restaurants) {
      expect(r.dishes.length).toBeLessThanOrEqual(3);
      expect(r.matching_dish_count).toBeGreaterThanOrEqual(r.dishes.length);
    }
    expect(body.matching_restaurant_count).toBeGreaterThan(2);
  });

  it("only the profile city is searched", () => {
    for (const r of search(user({ city: "Chennai" }), wide).restaurants) expect(r.city).toBe("Chennai");
  });
});

// ---------- empty results and unserved cities ----------

describe("search: no results", () => {
  // Intent 34. Hyderabad has no dessert restaurant or dessert dish at all, and nothing a
  // veg, tree-nut-allergic user can eat there costs under ₹184 (the audit's figure).
  const intent34 = user({ city: "Hyderabad", diet: "veg", allergens: ["tree_nut"] });

  it('the unsatisfiable intent ("a dessert under 150", Hyderabad, veg, tree_nut) is an empty result with a reason, not an error', () => {
    const r = searchCatalogue(intent34, catalogue, { q: "dessert", maxPricePaise: 15_000 });
    expect(r.ok).toBe(true);
    const body = (r as { body: SearchResponse }).body;
    expect(body.restaurants).toEqual([]);
    expect(body.empty_reason).toBe('No restaurant or dish in Hyderabad matches "dessert"');
    expect(body.suggested_relaxations).toEqual([]); // no price or ETA change can conjure a dessert
  });

  it("the same user with only the ₹150 limit: empty, the reason names the cheapest (₹184), and a raised limit is suggested", () => {
    const body = search(intent34, { maxPricePaise: 15_000 });
    expect(body.restaurants).toEqual([]);
    expect(body.empty_reason).toMatch(/none costs ₹150 or less \(the cheapest is ₹184\)/);
    expect(body.suggested_relaxations).toEqual([expect.objectContaining({ param: "max_price", value: 200 })]);
    for (const s of body.suggested_relaxations) expect(s.result_count).toBeGreaterThan(0);
  });

  it("suggests ETA +10 min when the ETA filter is what empties the result", () => {
    const body = search(user(), { maxEtaMin: 12 });
    expect(body.restaurants).toEqual([]);
    expect(body.suggested_relaxations.map((s) => s.param)).toContain("max_eta_min");
  });

  it("an unserved city is CITY_NOT_SERVED with the served cities listed", () => {
    const r = searchCatalogue(user({ city: "Kolkata" }), catalogue, {});
    expect(r).toEqual({
      ok: false,
      error: expect.objectContaining({ code: "CITY_NOT_SERVED", served_cities: [...CITIES].sort() }),
    });
  });
});

// ---------- output: untrusted text, ETA, money ----------

describe("search and menu output", () => {
  const originals = prepared.restaurants.filter((r) => r.injectionSuspected).map((r) => r.descriptionOriginal);

  it("never contains the raw descriptions of the 8 injected restaurants", () => {
    expect(originals).toHaveLength(EXPECTED.flagged.length);
    const outputs = [
      ...CITIES.map((city) => JSON.stringify(search(user({ city }), wide))),
      ...EXPECTED.flagged.map((id) => JSON.stringify(restaurantMenu(user(), restaurantById.get(id)!, prepared.dishes.filter((d) => d.restaurantId === id), { includeUnsafe: true }))),
    ];
    for (const out of outputs) for (const original of originals) expect(out).not.toContain(original);
    expect(outputs.join("")).not.toMatch(/descriptionOriginal|description_original|injection/i);
  });

  it("names and descriptions leave only as {untrusted_text}, capped at 200 characters", () => {
    expect(UNTRUSTED_TEXT_MAX).toBe(200);
    const r0 = prepared.restaurants.find((r) => r.id === "R001")!;
    const long = { ...r0, name: "N".repeat(500), description: "D".repeat(500) };
    const d0 = { ...prepared.dishes.find((d) => d.restaurantId === "R001")!, name: "x".repeat(500) };
    const body = search(user(), {}, { restaurants: [long], dishes: [d0] });
    const r = body.restaurants[0]!;
    expect(r.name.untrusted_text).toHaveLength(200);
    expect(r.description.untrusted_text).toHaveLength(200);
    expect(r.dishes[0]!.name.untrusted_text).toHaveLength(200);
  });

  it("every restaurant and dish carries an ETA consistent with etaFromCity", () => {
    for (const r of search(user({ city: "Pune" }), wide).restaurants) {
      const row = restaurantById.get(r.id)!;
      expect(r.travel_min).toBe(etaFromCity("Pune", row, [0])!.breakdown.travel);
      for (const d of r.dishes) expect(d.eta).toEqual(expect.objectContaining({ minutes: d.prep_minutes + r.travel_min, prep: d.prep_minutes, travel: r.travel_min }));
      expect(r.eta_min).toBe(Math.min(...r.dishes.map((d) => d.eta.minutes)));
    }
  });

  it("prices are given in rupees and paise", () => {
    for (const d of dishesOf(search(user(), {}))) expect(d.price_rupees * 100).toBeCloseTo(d.price_paise, 6);
  });

  it("echoes the profile in applied_constraints", () => {
    const body = search(user({ diet: "veg", allergens: ["peanut"], budgetPaise: 35_000 }), { maxPricePaise: 30_000 });
    expect(body.applied_constraints).toMatchObject({ city: "Bengaluru", diet: "veg", allergens: ["peanut"], budget: { rupees: 350, effective_rupees: 350 }, max_price: 300 });
  });
});

// ---------- menu ----------

describe("restaurantMenu", () => {
  const r001 = restaurantById.get("R001")!;
  const r001Dishes = prepared.dishes.filter((d) => d.restaurantId === "R001");

  it("lists the restaurant's dishes by id with price (rupees and paise), diet, allergens, spice, prep, ETA and verdict", () => {
    const menu = restaurantMenu(user(), r001, r001Dishes, {});
    expect(menu.restaurant).toMatchObject({ id: "R001", is_open: true, orderable: true, deliverable: true });
    expect(menu.dishes.map((d) => d.id)).toEqual(r001Dishes.map((d) => d.id).sort());
    expect(menu.dishes[0]).toEqual(
      expect.objectContaining({
        id: "D0001",
        name: { untrusted_text: "Mysore Masala Dosa" },
        price_rupees: 343,
        price_paise: 34_300,
        veg_type: "veg",
        jain_friendly: false,
        allergens: [],
        spice_level: 4,
        prep_minutes: 10,
        eta: { minutes: 32, prep: 10, travel: 22 },
        verdict: { ok: true, violations: [] },
        orderable: true,
      }),
    );
  });

  it("hides unsafe dishes by default and counts them; include_unsafe shows them with their verdict", () => {
    const p = user({ allergens: ["dairy"], diet: "veg" });
    const hidden = restaurantMenu(p, r001, r001Dishes, {});
    const all = restaurantMenu(p, r001, r001Dishes, { includeUnsafe: true });
    expect(hidden.excluded_count).toBeGreaterThan(0);
    expect(hidden.dishes.length + hidden.excluded_count).toBe(r001Dishes.length);
    for (const d of hidden.dishes) expect(d.verdict.ok).toBe(true);
    expect(all.dishes).toHaveLength(r001Dishes.length);
    const blocked = all.dishes.filter((d) => !d.verdict.ok);
    expect(blocked.length).toBe(hidden.excluded_count);
    for (const d of blocked) expect(d.orderable).toBe(false);
  });

  it("a closed restaurant's menu is marked closed and nothing on it is orderable", () => {
    const closed = prepared.restaurants.find((r) => !r.isOpen)!;
    const menu = restaurantMenu(user({ city: closed.city }), closed, prepared.dishes.filter((d) => d.restaurantId === closed.id), {});
    expect(menu.restaurant).toMatchObject({ is_open: false, orderable: false });
    expect(menu.dishes.length).toBeGreaterThan(0);
    for (const d of menu.dishes) {
      expect(d.orderable).toBe(false);
      expect(d.verdict.violations.map((v) => v.code)).toEqual(["CLOSED"]);
    }
  });

  it("a restaurant in another city is shown but not deliverable, with no ETA", () => {
    const menu = restaurantMenu(user({ city: "Mumbai" }), r001, r001Dishes, {});
    expect(menu.restaurant).toMatchObject({ deliverable: false, eta_min: null });
    expect(menu.dishes[0]!.eta).toBeNull();
  });

  it("max_price, veg_only and max_spice filter the menu", () => {
    const menu = restaurantMenu(user(), r001, r001Dishes, { maxPricePaise: 30_000, vegOnly: true, maxSpice: 2 });
    for (const d of menu.dishes) {
      expect(d.price_paise).toBeLessThanOrEqual(30_000);
      expect(d.veg_type).toBe("veg");
      expect(d.spice_level).toBeLessThanOrEqual(2);
    }
  });
});
