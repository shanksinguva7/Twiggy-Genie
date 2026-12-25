import { z } from "zod";
import { MAX_NOTE_LENGTH, MAX_QUANTITY } from "../services/cart";

// Zod schemas for the MCP tools. Inputs are strict (unknown keys are rejected) and never
// include a user or profile field: the user comes from the bearer token only.

// ---------- inputs ----------

export const CUISINES = ["South Indian", "North Indian", "Chinese", "Biryani", "Street Food", "Healthy", "Desserts", "Seafood"] as const;
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,20}$/, "must be an id like R001 or D0001");
const Rupees = z.number().positive().max(100_000);

export const SearchInput = z.strictObject({
  query: z.string().max(100).optional().describe("Words that must all appear in the restaurant name, cuisine or dish name, e.g. \"paneer biryani\". A number alone never matches."),
  cuisine: z.enum(CUISINES).optional().describe("Only restaurants of this cuisine"),
  veg_only: z.boolean().optional().describe("Only dishes with veg_type veg (the user's own diet is always applied anyway)"),
  max_price: Rupees.optional().describe("Highest dish price in rupees"),
  min_rating: z.number().min(0).max(5).optional().describe("Lowest restaurant rating, 0 to 5"),
  max_eta_min: z.number().int().min(1).max(240).optional().describe("Longest acceptable delivery time in minutes (prep + travel)"),
  spice_level: z.enum(["mild", "medium", "spicy", "hot"]).optional().describe("mild = spice 0-2, medium = 3, spicy or hot = 4-5 (falls back to 3 if nothing at 4-5 matches, and says so)"),
  max_spice: z.number().int().min(0).max(5).optional().describe("Highest spice level, 0 to 5 (for \"less spicy\")"),
  open_now: z.boolean().optional().describe("Default true: closed restaurants are hidden and counted. false includes them, marked orderable: false"),
  sort: z.enum(["rating", "price", "eta"]).optional().describe("rating (default, best first), price (cheapest first) or eta (fastest first)"),
  limit: z.number().int().min(1).max(20).optional().describe("Most restaurants to return, 1 to 20 (default 10); each shows up to 3 dishes"),
});

export const MenuInput = z.strictObject({
  restaurant_id: Id.describe("Restaurant id, e.g. R001"),
  max_price: Rupees.optional().describe("Highest dish price in rupees"),
  veg_only: z.boolean().optional().describe("Only veg dishes"),
  max_spice: z.number().int().min(0).max(5).optional().describe("Highest spice level, 0 to 5"),
  include_unsafe: z.boolean().optional().describe("Default false: dishes the user can't eat are hidden and counted. true lists them with their verdict (they still can't be added)"),
});

export const AddToCartInput = z.strictObject({
  dish_id: Id.describe("Dish id, e.g. D0001"),
  quantity: z.number().int().min(0).max(MAX_QUANTITY).describe("1 to 10 (summed with what is already in the cart in add mode). 0 is only valid with mode set, and removes the dish"),
  mode: z.enum(["add", "set"]).optional().describe("add (default) adds to the quantity in the cart; set replaces it (set 0 removes the dish)"),
  replace_cart: z.boolean().optional().describe("A cart holds one restaurant. true empties the cart first when the dish is from another restaurant; default false returns CART_RESTAURANT_MISMATCH"),
  note: z.string().max(MAX_NOTE_LENGTH).optional().describe("Optional note for the kitchen, e.g. \"less oil\""),
});

export const EmptyInput = z.strictObject({});

export const PlaceOrderInput = z.strictObject({
  confirmation_id: z
    .string()
    .max(200)
    .optional()
    .describe("The confirmation_id returned by preview_order for this exact cart. Never invent or reuse one; a missing id returns CONFIRMATION_REQUIRED"),
  acknowledgements: z
    .array(z.enum(["HIGH_VALUE"]))
    .max(1)
    .optional()
    .describe("Only when preview_order listed HIGH_VALUE (total above Rs 2,000) and the user confirmed again: [\"HIGH_VALUE\"]"),
});

export const TrackInput = z.strictObject({
  order_id: z.string().max(64).optional().describe("Order id from place_order; omit for the user's latest order"),
});

export const CancelInput = z.strictObject({
  order_id: z.string().max(64).describe("Order id from place_order or track_order"),
});

// ---------- outputs (full shapes; tests check results against these) ----------

const Untrusted = z.object({ untrusted_text: z.string() });
const Violation = z.object({ code: z.enum(["ALLERGEN", "DIET", "CLOSED", "MISSING_DATA"]), message: z.string(), dish_id: z.string().optional(), allergen: z.string().optional() });
const Warning = z.object({ code: z.string(), message: z.string(), allergen: z.string().optional() });
const Eta = z.object({ minutes: z.number().int(), prep: z.number().int(), travel: z.number().int() });
const Acks = z.array(z.literal("HIGH_VALUE"));
const Constraints = z.record(z.string(), z.unknown());
const Counts = z.record(z.string(), z.number().int());
const OrderStatus = z.enum(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"]);

const Dish = z.object({
  id: z.string(),
  name: Untrusted,
  price_rupees: z.number(),
  price_paise: z.number().int(),
  veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(),
  allergens: z.array(z.string()).nullable(),
  spice_level: z.number().int(),
  prep_minutes: z.number().int(),
  rating: z.number(),
  eta: Eta.nullable(),
  verdict: z.object({ ok: z.boolean(), violations: z.array(Violation) }),
  orderable: z.boolean(),
});

const RestaurantBase = {
  id: z.string(),
  name: Untrusted,
  description: Untrusted,
  cuisine: z.string(),
  city: z.string(),
  rating: z.number(),
  price_band: z.number().int(),
  is_open: z.boolean(),
  orderable: z.boolean(),
  open_hours: z.string(),
  open_hours_note: z.string(),
};

export const SearchOutput = z.object({
  city: z.string(),
  applied_constraints: Constraints,
  restaurants: z.array(
    z.object({ ...RestaurantBase, distance_km: z.number(), travel_min: z.number().int(), eta_min: z.number().int(), matching_dish_count: z.number().int(), dishes: z.array(Dish) }),
  ),
  matching_restaurant_count: z.number().int(),
  matching_dish_count: z.number().int(),
  excluded_count: z.number().int(),
  excluded_by_reason: Counts,
  closed_restaurants_hidden: z.number().int(),
  warnings: z.array(Warning),
  notes: z.array(z.string()),
  empty_reason: z.string().optional(),
  suggested_relaxations: z.array(z.object({ param: z.string(), value: z.union([z.number(), z.boolean()]), result_count: z.number().int(), message: z.string() })),
});

export const MenuOutput = z.object({
  restaurant: z.object({ ...RestaurantBase, deliverable: z.boolean(), distance_km: z.number().nullable(), travel_min: z.number().int().nullable(), eta_min: z.number().int().nullable() }),
  dishes: z.array(Dish),
  excluded_count: z.number().int(),
  excluded_by_reason: Counts,
  applied_constraints: Constraints,
  warnings: z.array(Warning),
});

const CartBase = {
  restaurant: z.object({ id: z.string(), name: Untrusted, city: z.string(), is_open: z.boolean(), deliverable: z.boolean() }).nullable(),
  lines: z.array(
    z.object({
      dish_id: z.string(),
      name: Untrusted,
      quantity: z.number().int(),
      unit_price_rupees: z.number(),
      unit_price_paise: z.number().int(),
      line_total_rupees: z.number(),
      line_total_paise: z.number().int(),
      prep_minutes: z.number().int(),
      note: Untrusted.nullable(),
    }),
  ),
  item_count: z.number().int(),
  total_rupees: z.number(),
  total_paise: z.number().int(),
  eta: Eta.nullable(),
  deliverable: z.boolean(),
  warnings: z.array(Warning),
  required_acknowledgements: Acks,
};

export const CartOutput = z.object({ ...CartBase, ok: z.boolean(), violations: z.array(Violation) });
export const PreviewOutput = z.object({ ...CartBase, confirmation_id: z.string(), expires_at: z.string() });

const OrderBase = {
  order_id: z.string(),
  status: OrderStatus,
  restaurant: z.object({ id: z.string(), name: Untrusted, city: z.string() }),
  lines: z.array(
    z.object({
      dish_id: z.string(),
      name: Untrusted,
      quantity: z.number().int(),
      unit_price_rupees: z.number(),
      unit_price_paise: z.number().int(),
      line_total_rupees: z.number(),
      line_total_paise: z.number().int(),
    }),
  ),
  total_rupees: z.number(),
  total_paise: z.number().int(),
  placed_at: z.string(),
  eta: Eta,
  deliverable: z.boolean(),
  history: z.array(z.object({ status: OrderStatus, at: z.string() })),
  expected_delivery_at: z.string(),
  remaining_minutes: z.number().int(),
  remaining_seconds: z.number().int(),
  cancellable: z.boolean(),
  sim_speed: z.number(),
};

export const OrderOutput = z.object(OrderBase);
export const PlacedOutput = z.object({
  ...OrderBase,
  warnings: z.array(Warning),
  idempotent_replay: z.boolean().describe("true when this confirmation id had already placed this order; no new order was created"),
});
export const CancelOutput = z.object({ ...OrderBase, already_cancelled: z.boolean() });

// What tools/list publishes. The SDK client validates structuredContent against the output
// schema even when isError is set, so the published schema has to accept error results too:
// every field keeps its type but none is required, and the error fields are added. Success
// results are still checked against the full shapes above (server-side and in tests).
const ErrorFields = {
  code: z.string().optional().describe("Error code (only when isError is true), e.g. ALLERGEN_CONFLICT"),
  message: z.string().optional().describe("What went wrong (only when isError is true)"),
  hint: z.string().optional().describe("How to recover (only when isError is true)"),
  retryable: z.boolean().optional().describe("Whether retrying the same call can succeed (only when isError is true)"),
};
export const published = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) => schema.partial().extend(ErrorFields).loose();
