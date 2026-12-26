import { describe, expect, it } from "vitest";
import { ungrounded, vocabulary } from "../src/genie/grounding";
import { checkCart, narrowSearch, updateLimits, type Limits } from "../src/genie/limits";

const parse = (text: string, prev: Limits = {}) => updateLimits(prev, text);

describe("updateLimits", () => {
  it("reads a total budget, a per-dish price and a delivery time", () => {
    expect(parse("order something spicy under 300 that arrives in 30 minutes")).toEqual({ max_total_rupees: 300, max_eta_min: 30 });
    expect(parse("a dessert under ₹150")).toEqual({ max_total_rupees: 150 });
    expect(parse("dinner below Rs. 1,200 within an hour")).toEqual({ max_total_rupees: 1200, max_eta_min: 60 });
    expect(parse("biryani for 4, under 250 each")).toEqual({ max_price_rupees: 250 });
    expect(parse("budget of 500")).toEqual({ max_total_rupees: 500 });
    expect(parse("Raise my limit to Rs 544")).toEqual({ max_total_rupees: 544 });
  });

  it("reads Hinglish amounts and times", () => {
    expect(parse("kuch spicy bhej do, 300 se kam")).toEqual({ max_total_rupees: 300 });
    expect(parse("200 rupaye tak, 30 min mein")).toEqual({ max_total_rupees: 200, max_eta_min: 30 });
  });

  it("doesn't take counts, minutes or ratings for money", () => {
    expect(parse("chicken biryani for two")).toEqual({});
    expect(parse("order 10 paneer biryanis for the office")).toEqual({});
    expect(parse("under 30 minutes please")).toEqual({ max_eta_min: 30 });
    expect(parse("up to 4 people")).toEqual({});
  });

  it("keeps earlier limits across messages, and a new value replaces the old", () => {
    const first = parse("a dessert under 150");
    expect(parse("South Indian then", first)).toBe(first);
    expect(parse("ok make it under 400", first)).toEqual({ max_total_rupees: 400 });
    expect(parse("actually under 200 each", first)).toEqual({ max_total_rupees: 150, max_price_rupees: 200 });
    expect(parse("not under 300, make it under 500")).toEqual({ max_total_rupees: 500 });
  });

  it("clears a limit when the user drops it", () => {
    const prev: Limits = { max_total_rupees: 150, max_price_rupees: 100, max_eta_min: 30 };
    expect(parse("no budget, just get it", prev)).toEqual({ max_eta_min: 30 });
    expect(parse("price doesn't matter", prev)).toEqual({ max_eta_min: 30 });
    expect(parse("no rush", prev)).toEqual({ max_total_rupees: 150, max_price_rupees: 100 });
  });

  it("adds allergens named in chat, and takes back only what chat added", () => {
    expect(parse("no peanuts, I am vegetarian")).toEqual({ avoid_allergens: ["peanut"], veg_only: true });
    expect(parse("a dinner without dairy under 350")).toEqual({ max_total_rupees: 350, avoid_allergens: ["dairy"] });
    expect(parse("chinese food, I am allergic to soy and eggs")).toEqual({ avoid_allergens: ["egg", "soy"] });
    expect(parse("jain food, gluten free")).toEqual({ avoid_allergens: ["gluten"] });
    expect(parse("no tree nuts please")).toEqual({ avoid_allergens: ["tree_nut"] });
    expect(parse("no onion, no thanks")).toEqual({});
    expect(parse("dairy is fine actually", { avoid_allergens: ["dairy", "soy"] })).toEqual({ avoid_allergens: ["soy"] });
  });

  it("asks for veg only on 'vegetarian' but not on 'non-veg'", () => {
    expect(parse("veg only today")).toEqual({ veg_only: true });
    expect(parse("a vegetarian dinner")).toEqual({ veg_only: true });
    expect(parse("non-veg is fine", { veg_only: true })).toEqual({});
    expect(parse("non vegetarian thali")).toEqual({});
  });
});

describe("narrowSearch", () => {
  it("caps dish prices by the budget, keeps the model's stricter values and adds the time and veg limits", () => {
    const l: Limits = { max_total_rupees: 150, max_eta_min: 30, veg_only: true };
    expect(narrowSearch(l, "search_restaurants", { query: "dosa" })).toEqual({ query: "dosa", max_price: 150, max_eta_min: 30, veg_only: true });
    expect(narrowSearch(l, "search_restaurants", { max_price: 120, max_eta_min: 45 })).toEqual({ max_price: 120, max_eta_min: 30, veg_only: true });
    expect(narrowSearch({ max_total_rupees: 500, max_price_rupees: 200 }, "get_menu", { restaurant_id: "R1" })).toEqual({ restaurant_id: "R1", max_price: 200 });
    expect(narrowSearch(l, "add_to_cart", { dish_id: "D1" })).toEqual({ dish_id: "D1" });
    expect(narrowSearch({}, "search_restaurants", { query: "x" })).toEqual({ query: "x" });
  });
});

describe("checkCart", () => {
  const cart = { lines: [{ dish_id: "D1", quantity: 2, unit_price_rupees: 120 }], total_rupees: 240, eta: { minutes: 40 } };
  const facts = (id: string) => (id === "D1" ? { name: "Egg Curry", veg_type: "egg", allergens: ["egg"] } : undefined);

  it("passes a cart inside every limit", () => {
    expect(checkCart({ max_total_rupees: 300, max_eta_min: 45 }, cart, facts)).toEqual([]);
  });

  it("names each limit the cart breaks", () => {
    expect(checkCart({ max_total_rupees: 200, max_price_rupees: 100, max_eta_min: 30, avoid_allergens: ["egg"], veg_only: true }, cart, facts)).toEqual([
      "The total is Rs 240, over the user's limit of Rs 200.",
      "Delivery takes 40 minutes, over the user's limit of 30 minutes.",
      "Egg Curry costs Rs 120, over the user's limit of Rs 100 per dish.",
      "Egg Curry is egg, and the user asked for veg only.",
      "Egg Curry contains egg, which the user asked to avoid.",
    ]);
  });

  it("blocks a dish whose allergens are unknown when the user asked to avoid one", () => {
    expect(checkCart({ avoid_allergens: ["soy"] }, cart, () => ({ name: "Mystery Bowl", allergens: null }))).toEqual(["Mystery Bowl: no allergen information, and the user asked to avoid soy."]);
  });
});

describe("ungrounded", () => {
  const vocab = vocabulary([
    { name: "Mysore Masala Dosa", restaurant_name: "Sweet Corner 85", cuisine: "South Indian" },
    { name: "Veg Hakka Noodles", restaurant_name: "Wok Express 12", cuisine: "Chinese" },
  ]);

  it("passes options built from dish, restaurant and cuisine names, plurals included", () => {
    expect(ungrounded(["South Indian", "Dosas", "Masala Dosa from Sweet Corner 85", "Chinese noodles"], vocab)).toEqual([]);
  });

  it("passes neutral and limit options", () => {
    expect(ungrounded(["Something else", "Less spicy", "Keep one portion", "Raise my limit to Rs 200", "Keep my budget"], vocab)).toEqual([]);
  });

  it("refuses options that name anything no search returned", () => {
    expect(ungrounded(["Ice Cream", "North Indian sweets", "Biryani", "South Indian"], vocab)).toEqual(["Ice Cream", "North Indian sweets", "Biryani"]);
    expect(ungrounded(["Desserts"], vocabulary([]))).toEqual(["Desserts"]);
  });
});
