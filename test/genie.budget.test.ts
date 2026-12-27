import { describe, expect, it } from "vitest";
import { budgetChange, nothingButBudget } from "../src/genie/budget";
import { describeStep, withoutIds } from "../web/src/steps";

describe("a budget change in chat", () => {
  it("reads a new default budget, in English and Hinglish", () => {
    const cases: [string, number][] = [
      ["change my budget to 800", 80_000],
      ["Set my default budget to ₹1,200 please", 120_000],
      ["make my budget 650", 65_000],
      ["raise my budget to Rs 900.50", 90_050],
      ["update the budget to 700 rupees", 70_000],
      ["lower my budget to 300", 30_000],
      ["mera budget 800 kar do", 80_000],
      ["budget ko 700 karo", 70_000],
    ];
    for (const [text, paise] of cases) expect(budgetChange(text)?.paise, text).toBe(paise);
  });

  it("an amount that isn't a valid budget is still a request, with no value", () => {
    expect(budgetChange("change my budget to 0")).toEqual({ phrase: "change my budget to 0", paise: null });
    expect(budgetChange("set my budget to 99999999")?.paise).toBeNull();
  });

  it("a limit for this order, a negation or another limit is not a budget change", () => {
    for (const m of ["under 300", "my budget is 300", "budget of 500", "something under 300 please", "set my budget to 300 for this order", "change my budget to 400 just for now", "don't change my budget to 800", "budget 800 mat karo", "change the limit to 300", "make it 2", "what is my budget?"]) {
      expect(budgetChange(m), m).toBeNull();
    }
  });

  it("tells a bare change from one that asks for more", () => {
    const only = (t: string) => nothingButBudget(t, budgetChange(t)!);
    expect(only("change my budget to 800")).toBe(true);
    expect(only("ok, please set my budget to Rs 800 now")).toBe(true);
    expect(only("change my budget to 800 and find me biryani")).toBe(false);
  });
});

describe("the trace in plain words", () => {
  it("one sentence per step, with no JSON, raw arguments or ids", () => {
    const names = { DTEST02: "Test Lemon Rice" };
    expect(describeStep({ tool: "search_restaurants", args: { query: "paneer biryani", veg_only: true, max_price: 300 }, ok: true })).toBe('Searched restaurants for "paneer biryani" (veg only, up to Rs 300).');
    expect(describeStep({ tool: "search_restaurants", args: { cuisine: "South Indian", max_eta_min: 30 }, ok: true })).toBe("Searched restaurants for South Indian food (within 30 minutes).");
    expect(describeStep({ tool: "get_menu", args: { restaurant_id: "R001", max_spice: 2 }, ok: true })).toBe("Read a restaurant's menu (spice 2 or less).");
    expect(describeStep({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 2 }, ok: true }, names)).toBe("Added 2 × Test Lemon Rice to the cart.");
    expect(describeStep({ tool: "add_to_cart", args: { dish_id: "D0754", quantity: 1, replace_cart: true }, ok: true })).toBe("Added 1 × a dish to the cart, replacing the cart.");
    expect(describeStep({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 3, mode: "set" }, ok: true }, names)).toBe("Changed Test Lemon Rice to 3 in the cart.");
    expect(describeStep({ tool: "add_to_cart", args: { dish_id: "DTEST02", quantity: 0, mode: "set" }, ok: true }, names)).toBe("Removed Test Lemon Rice from the cart.");
    expect(describeStep({ tool: "offer_dishes", args: { question: "Which?", dish_ids: ["D1", "D2", "D3"] }, ok: true })).toBe("Showed you 3 dishes to choose from.");
    expect(describeStep({ tool: "place_order", args: { confirmation_id: "(held by Genie)" }, ok: true })).toBe("Placed the order.");
    expect(describeStep({ tool: "view_cart", args: {}, ok: true })).toBe("Checked the cart.");
    expect(describeStep({ tool: "something_new", args: { x: 1 }, ok: true })).toBe("Ran a step.");
  });

  it("a failed step says what failed and why, in words", () => {
    expect(describeStep({ tool: "add_to_cart", args: { dish_id: "D0003", quantity: 1 }, ok: false, error_code: "ALLERGEN_CONFLICT" })).toBe("Couldn't add a dish: it contains one of your allergens.");
    expect(describeStep({ tool: "preview_order", args: {}, ok: false, error_code: "USER_LIMIT" })).toBe("Couldn't prepare the order summary: it doesn't fit the limits you set.");
    expect(describeStep({ tool: "ask_user", args: { question: "?", options: ["Ice Cream"] }, ok: false, error_code: "UNGROUNDED_OPTIONS" })).toBe("Couldn't ask that question: the choices weren't from the search results.");
    expect(describeStep({ tool: "get_menu", args: { restaurant_id: "R999" }, ok: false, error_code: "SOMETHING_ELSE" })).toBe("Couldn't read the menu: it was refused.");
  });

  it("ids are taken out of text the chat shows", () => {
    expect(withoutIds("Shall I add D0754?")).toBe("Shall I add?");
    expect(withoutIds("Kadai Paneer (D0754) from Masala Kitchen (R017) is Rs 228.")).toBe("Kadai Paneer from Masala Kitchen is Rs 228.");
    expect(withoutIds("Rs 300 for 2")).toBe("Rs 300 for 2");
  });
});
