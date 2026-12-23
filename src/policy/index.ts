import type { Diet } from "../profile";

// Guardrail policy (PLAN M5): pure functions, no DB and no I/O. Tests-first stub; the
// implementation follows in the next commit.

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

export const HIGH_VALUE_THRESHOLD_PAISE = 200_000;

export function checkDish(_profile: PolicyProfile, _dish: PolicyDish, _restaurant: PolicyRestaurant | undefined): DishCheck {
  throw new Error("not implemented");
}

export function checkCart(_profile: PolicyProfile, _lines: readonly CartLine[], _restaurantsById: RestaurantsById): CartCheck {
  throw new Error("not implemented");
}

export function requiredAcks(_totalPaise: number): Ack[] {
  throw new Error("not implemented");
}

export function unknownAllergens(_profile: PolicyProfile): string[] {
  throw new Error("not implemented");
}
