import { describe, expect, it } from "vitest";
import { namesRestaurant, pickUsual, usualRequest, type PastOrder } from "../src/genie/usual";

describe("asking for the usual", () => {
  it("reads the request, with a restaurant when one is named, in English and Hinglish", () => {
    expect(usualRequest("order my usual")).toEqual({ restaurant: null });
    expect(usualRequest("the usual please")).toEqual({ restaurant: null });
    expect(usualRequest("mera usual mangwa do")).toEqual({ restaurant: null });
    expect(usualRequest("hamesha wala order bhej do")).toEqual({ restaurant: null });
    expect(usualRequest("my usual from Meghana's please")).toEqual({ restaurant: "Meghana's" });
    expect(usualRequest("Meghana Foods se mera usual")).toEqual({ restaurant: "Meghana Foods" });
    expect(usualRequest("bhai mujhe Meghana Foods se mera usual bhej do")).toEqual({ restaurant: "Meghana Foods" });
  });

  it("other messages are not a request for the usual", () => {
    for (const m of ["a dosa please", "not my usual, something new", "usually I eat dosa", "make it two", "is this usual?"]) expect(usualRequest(m), m).toBeNull();
  });

  it("matches a named restaurant by its words", () => {
    expect(namesRestaurant("Meghana Foods 12", "Meghana's")).toBe(true);
    expect(namesRestaurant("Test Kitchen One", "test kitchen two")).toBe(false);
  });
});

describe("choosing the usual", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 20, 12, m));
  const order = (restaurant_id: string, lines: [string, number][], m: number): PastOrder => ({
    restaurant_id,
    restaurant_name: restaurant_id === "R1" ? "Dosa Place" : "Biryani House",
    placed_at: at(m),
    lines: lines.map(([dish_id, quantity]) => ({ dish_id, name: dish_id, quantity })),
  });

  it("the order placed most often wins; the same dishes in any order count as one; ties go to the latest", () => {
    const orders = [order("R1", [["D1", 2], ["D2", 1]], 1), order("R2", [["D9", 1]], 2), order("R1", [["D2", 1], ["D1", 2]], 3)];
    expect(pickUsual(orders, null)).toMatchObject({ restaurant_id: "R1", times: 2, placed_at: at(3) });
    expect(pickUsual([order("R1", [["D1", 1]], 1), order("R2", [["D9", 1]], 2)], null)).toMatchObject({ restaurant_id: "R2", times: 1 });
    // A different quantity is a different order.
    expect(pickUsual([order("R1", [["D1", 1]], 1), order("R1", [["D1", 2]], 2)], null)!.lines[0]!.quantity).toBe(2);
  });

  it("only from the named restaurant, and none without history", () => {
    const orders = [order("R1", [["D1", 1]], 1), order("R1", [["D1", 1]], 2), order("R2", [["D9", 1]], 3)];
    expect(pickUsual(orders, "biryani house")).toMatchObject({ restaurant_id: "R2" });
    expect(pickUsual(orders, "pizza")).toBeNull();
    expect(pickUsual([], null)).toBeNull();
  });
});
