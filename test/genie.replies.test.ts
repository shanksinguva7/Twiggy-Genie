import { describe, expect, it } from "vitest";
import { dishIdsIn, labelFor, NO_CHOICES, resolveChoice, updateChoices, type OfferedDish } from "../src/genie/choices";
import { asksToPlace, mealKind, pairingHint, plainText, withoutPlaceQuestion } from "../src/genie/replies";

const dosa = { name: "Mysore Masala Dosa (Regular)", restaurant_name: "Sweet Corner 85", price_rupees: 272, rating: 4.3, eta_min: 22 };
const offered: OfferedDish[] = [
  { dish_id: "D2114", name: dosa.name, restaurant_name: dosa.restaurant_name, label: labelFor(dosa) },
  { dish_id: "D0412", name: "Kadai Paneer", restaurant_name: "Masala Kitchen 17", label: "Kadai Paneer · Masala Kitchen 17 · Rs 228" },
  { dish_id: "D0413", name: "Kadai Paneer", restaurant_name: "Punjab Grill 9", label: "Kadai Paneer · Punjab Grill 9 · Rs 240" },
];

describe("offered dishes and the user's pick", () => {
  it("labels an option with its name, restaurant, price, rating and ETA", () => {
    expect(labelFor(dosa)).toBe("Mysore Masala Dosa (Regular) · Sweet Corner 85 · Rs 272 · rated 4.3 · 22 min");
    expect(labelFor({ ...dosa, rating: undefined, eta_min: null, price_rupees: 2288 })).toBe("Mysore Masala Dosa (Regular) · Sweet Corner 85 · Rs 2,288");
  });

  it("picks by tapped label, by number, or by the dish's name", () => {
    expect(resolveChoice(offered, offered[1]!.label)).toBe("D0412");
    expect(resolveChoice(offered, "the second one")).toBe("D0412");
    expect(resolveChoice(offered, "3")).toBe("D0413");
    expect(resolveChoice(offered, "last")).toBe("D0413");
    expect(resolveChoice(offered, "pehla wala")).toBe("D2114");
    expect(resolveChoice(offered, "I'll have the mysore masala dosa")).toBe("D2114");
  });

  it("needs the restaurant to tell same-named dishes apart, and otherwise picks nothing", () => {
    expect(resolveChoice(offered, "kadai paneer")).toBeNull();
    expect(resolveChoice(offered, "kadai paneer from punjab grill")).toBe("D0413");
    expect(resolveChoice(offered, "something cheaper")).toBeNull();
    expect(resolveChoice(offered, "yes")).toBeNull();
    expect(resolveChoice([offered[0]!], "yes please")).toBe("D2114");
    expect(resolveChoice([], "the first one")).toBeNull();
  });

  it("counts a dish id the user typed as a pick, and keeps earlier picks", () => {
    expect(dishIdsIn("add Peanut Chikki (dish D0754) and D0412")).toEqual(["D0754", "D0412"]);
    expect(dishIdsIn("order for 2 people, D2 is not an id")).toEqual([]);
    const first = updateChoices({ ...NO_CHOICES, offered }, "the first one");
    expect(first.chosen).toEqual(["D2114"]);
    expect(updateChoices(first, "and D0754").chosen).toEqual(["D0754", "D2114"]);
    expect(updateChoices(first, "hmm")).toBe(first);
  });
});

describe("pairing", () => {
  it("treats biryani, dosa, chole bhature and thalis as complete meals, and curries as curries", () => {
    for (const n of ["Hyderabadi Chicken Biryani (Combo)", "Mysore Masala Dosa", "Chole Bhature", "Veg Thali", "Veg Pulao"]) expect(mealKind(n), n).toBe("complete");
    for (const n of ["Paneer Butter Masala", "Kadai Paneer", "Dal Tadka", "Chicken Curry", "Rajma"]) expect(mealKind(n), n).toBe("curry");
    for (const n of ["Jeera Rice", "Butter Naan", "Gulab Jamun"]) expect(mealKind(n), n).toBeNull();
  });

  it("hints at a side from the same menu for a curry, labelled as general knowledge", () => {
    expect(pairingHint("Kadai Paneer")).toMatch(/general knowledge, not from the data.*get_menu.*offer only sides it lists/);
    expect(pairingHint("Chole Bhature")).toBe("This is a complete meal: don't suggest a side.");
    expect(pairingHint("Jeera Rice")).toBeUndefined();
  });
});

describe("reply text", () => {
  it("finds a request to place the order, in English and Hinglish", () => {
    for (const t of ["Shall I place the order?", "Would you like me to place it?", "Place this order?", "Say yes to place it.", "Ready to order?", "Order kar du?"]) expect(asksToPlace(t), t).toBe(true);
    for (const t of ["Here are four options.", "Your order is on its way.", "Which one would you like?"]) expect(asksToPlace(t), t).toBe(false);
  });

  it("drops only the sentence that asks to place the order", () => {
    expect(withoutPlaceQuestion("I found Kadai Paneer for Rs 228. Would you like me to place the order? It arrives in 30 minutes.")).toBe("I found Kadai Paneer for Rs 228. It arrives in 30 minutes.");
  });

  it("removes markdown and turns field names into words", () => {
    expect(plainText("**Masala Dosa** is *spicy*: veg_type veg, spice_level 4.")).toBe("Masala Dosa is spicy: veg, spice 4 of 5.");
    expect(plainText("Options:\n* Idli (veg type: egg)\n- Pulao (veg_type=nonveg)")).toBe("Options:\n• Idli (egg)\n• Pulao (non-veg)");
    expect(plainText("`D2114`, jain_friendly: true, price_rupees 272")).toBe("D2114, Jain-friendly, price 272");
    expect(plainText("Rated 4.5 ★, Rs 2,288")).toBe("Rated 4.5 ★, Rs 2,288");
  });
});
