import { getTableColumns, sql } from "drizzle-orm";
import { boolean, check, doublePrecision, index, integer, pgEnum, pgTable, text } from "drizzle-orm/pg-core";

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
