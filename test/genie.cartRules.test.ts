import { describe, expect, it } from "vitest";
import { agreesToEmpty, asksToEmptyCart, editsCart, nothingButEmpty, perDishLimitNote, portionsAsked, tooManyOfOne, wantsEmptyCart } from "../src/genie/cartRules";
import { progressLine, THINKING } from "../web/src/progress";

describe("emptying the cart", () => {
  it("recognises a request to empty the cart, in English and Hinglish", () => {
    for (const m of ["empty my cart", "Clear the cart please", "empty cart", "reset my cart", "please clear out my whole cart", "start a new cart", "cart khali karo", "remove everything"]) {
      expect(wantsEmptyCart(m), m).toBe(true);
    }
  });

  it("a question about the cart, or a negation, is not a request", () => {
    for (const m of ["is my cart empty?", "why did you clear my cart?", "don't clear my cart", "what's in my cart", "add rice to my cart", "clear soup please"]) {
      expect(wantsEmptyCart(m), m).toBe(false);
    }
  });

  it("tells a bare request from one that asks for more", () => {
    expect(nothingButEmpty("empty my cart")).toBe(true);
    expect(nothingButEmpty("ok, please clear the cart now")).toBe(true);
    expect(nothingButEmpty("yes")).toBe(true);
    expect(nothingButEmpty("yes, empty it")).toBe(true);
    expect(nothingButEmpty("empty my cart and find me a dosa")).toBe(false);
    expect(nothingButEmpty("yes, and add the pulao")).toBe(false);
  });

  it("knows when Genie asked whether to empty the cart, and a yes to it", () => {
    expect(asksToEmptyCart("Your cart has lemon rice from Test Kitchen One. Shall I empty your cart first?")).toBe(true);
    expect(asksToEmptyCart("Do you want me to replace the cart with this dish?")).toBe(true);
    expect(asksToEmptyCart("Should I start a new cart?")).toBe(true);
    expect(asksToEmptyCart("Your cart has lemon rice. Want a side?")).toBe(false);
    expect(asksToEmptyCart("I emptied your cart.")).toBe(false);
    for (const m of ["yes", "haan", "yes, empty it", "ok", "empty it", "clear my cart"]) expect(agreesToEmpty(m), m).toBe(true);
    for (const m of ["no", "no, keep it", "yes?", "keep my cart"]) expect(agreesToEmpty(m), m).toBe(false);
  });
});

describe("an edit of the cart with no dish named", () => {
  it('recognises "make it two" and its kin, and not a request for food', () => {
    for (const m of ["make it two", "Make it 2 please", "ok, make that three", "change it to 4", "one more", "add one more", "double it", "another one", "remove it"]) expect(editsCart(m), m).toBe(true);
    for (const m of ["make it two lemon rice", "make it spicy", "two lemon rice", "make it under 300", "find me biryani", "yes"]) expect(editsCart(m), m).toBe(false);
  });
});

describe("at most 10 of one dish", () => {
  it("finds a count above 10 of a dish", () => {
    expect(tooManyOfOne("15 paneer tikka")).toBe(15);
    expect(tooManyOfOne("order 15 x dosa and 12 idli")).toBe(15);
    expect(tooManyOfOne("I want 20 plates of biryani")).toBe(20);
    expect(tooManyOfOne("15 biryani chahiye")).toBe(15);
    expect(tooManyOfOne("make it 15")).toBe(15);
    expect(tooManyOfOne("set the dosa to 12 please")).toBe(12);
    expect(tooManyOfOne("ok add 20")).toBe(20);
  });

  it("money, time, people and counts up to 10 are not a count above the limit", () => {
    for (const m of ["biryani under 300", "dosa in 30 minutes", "under 150 rupees", "Rs 250 pulao", "₹300 thali", "for 12 people", "300 se kam", "10 paneer biryanis", "budget 500 for biryani", "rated 45 stars", "DTEST02", "make it 10", "my budget is 500", "change the limit to 300", "make it under 300"]) {
      expect(tooManyOfOne(m), m).toBeNull();
    }
  });

  it("reads how many of a dish a request asks for, capped at 10", () => {
    expect(portionsAsked("order 10 paneer biryanis for the office")).toBe(10);
    expect(portionsAsked("two masala dosas please")).toBe(2);
    expect(portionsAsked("3 x idli")).toBe(3);
    expect(portionsAsked("15 lemon rice")).toBe(10);
    expect(portionsAsked("change my budget to 800 and find me lemon rice")).toBeNull();
    expect(tooManyOfOne("set my budget to 1500 and order 2 dosas")).toBeNull();
    for (const m of ["chicken biryani for two", "dinner for 12 people", "a dessert under 150", "dosa in 30 minutes", "egg fried rice please", "one dosa"]) expect(portionsAsked(m), m).toBeNull();
  });

  it("the note states the limit", () => {
    expect(perDishLimitNote(15)).toBe("You asked for 15, but I can add at most 10 of one dish per order.");
    expect(perDishLimitNote(null)).toBe("I can add at most 10 of one dish per order.");
  });
});

describe("the chat's progress line", () => {
  it("says what Genie is doing in words, never a tool name", () => {
    expect(progressLine([])).toBe(THINKING);
    expect(progressLine([{ tool: "view_cart", by: "genie" }])).toBe(THINKING);
    expect(progressLine([{ tool: "view_cart", by: "genie" }, { tool: "search_restaurants", by: "model" }])).toBe("Searching restaurants…");
    expect(progressLine([{ tool: "view_cart", by: "genie" }, { tool: "search_restaurants", by: "model" }, { tool: "offer_dishes", by: "model" }, { tool: "view_cart", by: "genie" }])).toBe("Picking options for you…");
    expect(progressLine([{ tool: "view_cart", by: "model" }])).toBe("Checking your cart…");
    expect(progressLine([{ tool: "get_menu", by: "model" }])).toBe("Reading the menu…");
    expect(progressLine([{ tool: "preview_order", by: "model" }])).toBe("Preparing your order summary…");
    expect(progressLine([{ tool: "place_order", by: "genie" }])).toBe("Placing your order…");
    expect(progressLine([{ tool: "something_new", by: "model" }])).toBe(THINKING);
  });
});
