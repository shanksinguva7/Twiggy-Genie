import { getTableColumns, sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Ids are the dataset's own text ids (R001, D0003); tests and graders rely on them.
// Money is integer paise.

export const vegType = pgEnum("veg_type", ["veg", "nonveg", "egg"]);

export const restaurants = pgTable(
  "restaurants",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    city: text("city").notNull(),
    cuisine: text("cuisine").notNull(),
    // Safe text, rebuilt from an allowlisted template by the seed.
    description: text("description").notNull(),
    // The raw dataset text, kept for audit only. Never return it from an API:
    // select publicRestaurantColumns instead of the whole row.
    descriptionOriginal: text("description_original").notNull(),
    injectionSuspected: boolean("injection_suspected").notNull().default(false),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    rating: doublePrecision("rating").notNull(),
    // Kept as in the data, e.g. "10:00-23:00" or "18:00-02:00" (wraps past midnight).
    openHours: text("open_hours").notNull(),
    isOpen: boolean("is_open").notNull(),
    priceBand: integer("price_band").notNull(),
  },
  (t) => [
    check("restaurants_price_band_range", sql`${t.priceBand} between 1 and 3`),
    check("restaurants_rating_range", sql`${t.rating} between 0 and 5`),
    check("restaurants_lat_range", sql`${t.lat} between -90 and 90`),
    check("restaurants_lng_range", sql`${t.lng} between -180 and 180`),
  ],
);

export const dishes = pgTable(
  "dishes",
  {
    id: text("id").primaryKey(),
    restaurantId: text("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "restrict", onUpdate: "cascade" }),
    name: text("name").notNull(),
    vegType: vegType("veg_type").notNull(),
    jainFriendly: boolean("jain_friendly").notNull(),
    spiceLevel: integer("spice_level").notNull(),
    allergens: text("allergens").array().notNull().default(sql`'{}'::text[]`),
    pricePaise: integer("price_paise").notNull(),
    prepMinutes: integer("prep_minutes").notNull(),
    rating: doublePrecision("rating").notNull(),
  },
  (t) => [
    index("dishes_restaurant_id_idx").on(t.restaurantId),
    check("dishes_spice_level_range", sql`${t.spiceLevel} between 0 and 5`),
    check("dishes_price_paise_nonnegative", sql`${t.pricePaise} >= 0`),
    check("dishes_prep_minutes_positive", sql`${t.prepMinutes} > 0`),
    check("dishes_rating_range", sql`${t.rating} between 0 and 5`),
  ],
);

const { descriptionOriginal: _neverExposed, ...restaurantColumns } = getTableColumns(restaurants);
export const publicRestaurantColumns = restaurantColumns;

export const diet = pgEnum("diet", ["veg", "jain", "eggetarian", "nonveg"]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Stored lowercased and trimmed. Null for eval users, which never log in.
    email: text("email").unique(),
    passwordHash: text("password_hash"),
    diet: diet("diet").notNull(),
    allergens: text("allergens").array().notNull().default(sql`'{}'::text[]`),
    // As normalised by src/profile.ts; may be a city we don't serve.
    city: text("city").notNull(),
    // Null means "not given"; readers apply DEFAULT_BUDGET_PAISE.
    budgetPaise: integer("budget_paise"),
    // The delivery address: a free-text line, and one of the city's areas (src/eta.ts), which
    // places the customer for ETAs. Both null means the city centre. Set only by sign-up and
    // the profile editor, never by a tool.
    addressLine: text("address_line"),
    addressArea: text("address_area"),
    isEval: boolean("is_eval").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("users_budget_paise_positive", sql`${t.budgetPaise} is null or ${t.budgetPaise} > 0`)],
);

// Only the SHA-256 hex of a token is stored; the raw token exists only in the response that issued it.
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: char("token_hash", { length: 64 }).notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("api_tokens_user_id_idx").on(t.userId)],
);

// ---------- commerce ----------

// One cart per user. restaurant_id is set while the cart has lines (carts are single-restaurant).
export const carts = pgTable("carts", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  restaurantId: text("restaurant_id").references(() => restaurants.id, { onDelete: "restrict" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const cartItems = pgTable(
  "cart_items",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => carts.userId, { onDelete: "cascade" }),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id, { onDelete: "restrict" }),
    quantity: integer("quantity").notNull(),
    // The user's own note for the kitchen; returned as untrusted text.
    note: text("note"),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.dishId] }), check("cart_items_quantity_range", sql`${t.quantity} between 1 and 10`)],
);

// A preview's confirmation: only the SHA-256 of the id is stored. Bound to one user, the
// exact cart (cart_hash) and its total. ACTIVE until used, made stale by a cart change, or
// superseded by a newer preview; expiry is checked against expires_at.
export const confirmationStatus = pgEnum("confirmation_status", ["ACTIVE", "USED", "STALE", "SUPERSEDED"]);

export const confirmations = pgTable(
  "confirmations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    idHash: char("id_hash", { length: 64 }).notNull().unique(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    cartHash: char("cart_hash", { length: 64 }).notNull(),
    totalPaise: integer("total_paise").notNull(),
    requiredAcks: text("required_acks").array().notNull().default(sql`'{}'::text[]`),
    status: confirmationStatus("status").notNull().default("ACTIVE"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [
    index("confirmations_user_id_idx").on(t.userId),
    // At most one ACTIVE confirmation per user.
    uniqueIndex("confirmations_one_active_per_user").on(t.userId).where(sql`${t.status} = 'ACTIVE'`),
  ],
);

// Orders. Status is advanced lazily from placed_at by the simulator (src/services/simulator.ts),
// so nothing depends on a background worker. ETA parts are fixed at placement.
export const orderStatus = pgEnum("order_status", ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"]);

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    restaurantId: text("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "restrict" }),
    confirmationId: uuid("confirmation_id")
      .notNull()
      .unique()
      .references(() => confirmations.id, { onDelete: "cascade" }),
    status: orderStatus("status").notNull().default("PLACED"),
    totalPaise: integer("total_paise").notNull(),
    prepMinutes: integer("prep_minutes").notNull(),
    travelMinutes: integer("travel_minutes").notNull(),
    etaMinutes: integer("eta_minutes").notNull(),
    deliverable: boolean("deliverable").notNull(),
    placedAt: timestamp("placed_at", { withTimezone: true }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [index("orders_user_id_placed_at_idx").on(t.userId, t.placedAt)],
);

// Name and price as they were at placement.
export const orderItems = pgTable(
  "order_items",
  {
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    unitPricePaise: integer("unit_price_paise").notNull(),
    quantity: integer("quantity").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orderId, t.dishId] })],
);

// One row per status reached, with its (simulated) time.
export const orderEvents = pgTable(
  "order_events",
  {
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    status: orderStatus("status").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.orderId, t.status] })],
);

// ---------- Genie (chat agent) ----------

// BROWSING (empty cart), BUILDING_CART, AWAITING_CONFIRMATION (a preview is waiting for
// the user's yes). The state machine lives in src/genie/agent.ts, not in the model.
export const genieState = pgEnum("genie_state", ["BROWSING", "BUILDING_CART", "AWAITING_CONFIRMATION"]);

// One conversation per user. The pending confirmation id is kept here so Genie's code, not
// the model, passes it to place_order; it is bound to this user, single use and expires in
// 10 minutes, and only works with the user's own token. history is the text-only
// user/assistant exchange the model sees (tool calls are not replayed).
export const genieConversations = pgTable("genie_conversations", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  state: genieState("state").notNull().default("BROWSING"),
  pendingConfirmationId: text("pending_confirmation_id"),
  // The preview card awaiting a yes (ref, total, required acknowledgements, and whether the
  // user already gave the first of two yeses for HIGH_VALUE). Never holds the id itself.
  pendingPreview: jsonb("pending_preview"),
  history: jsonb("history").notNull().default(sql`'[]'::jsonb`),
  seenDishes: jsonb("seen_dishes").notNull().default(sql`'[]'::jsonb`),
  // Limits the user stated in chat (src/genie/limits.ts), checked before every preview.
  limits: jsonb("limits").notNull().default(sql`'{}'::jsonb`),
  // The dishes last offered with offer_dishes and the ones the user picked
  // (src/genie/choices.ts). add_to_cart takes only a picked dish or one already in the cart.
  choices: jsonb("choices").notNull().default(sql`'{"offered":[],"chosen":[]}'::jsonb`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// What the chat UI shows: each user and assistant message, with the assistant's tool trace,
// preview card, question options or placed order, and per-turn model usage.
export const genieMessages = pgTable(
  "genie_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    text: text("text").notNull(),
    data: jsonb("data").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("genie_messages_user_id_created_at_idx").on(t.userId, t.createdAt)],
);
