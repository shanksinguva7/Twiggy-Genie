CREATE TYPE "public"."veg_type" AS ENUM('veg', 'nonveg', 'egg');--> statement-breakpoint
CREATE TABLE "dishes" (
	"id" text PRIMARY KEY NOT NULL,
	"restaurant_id" text NOT NULL,
	"name" text NOT NULL,
	"veg_type" "veg_type" NOT NULL,
	"jain_friendly" boolean NOT NULL,
	"spice_level" integer NOT NULL,
	"allergens" text[] DEFAULT '{}'::text[] NOT NULL,
	"price_paise" integer NOT NULL,
	"prep_minutes" integer NOT NULL,
	"rating" double precision NOT NULL,
	CONSTRAINT "dishes_spice_level_range" CHECK ("dishes"."spice_level" between 0 and 5),
	CONSTRAINT "dishes_price_paise_nonnegative" CHECK ("dishes"."price_paise" >= 0),
	CONSTRAINT "dishes_prep_minutes_positive" CHECK ("dishes"."prep_minutes" > 0),
	CONSTRAINT "dishes_rating_range" CHECK ("dishes"."rating" between 0 and 5)
);
--> statement-breakpoint
CREATE TABLE "restaurants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"city" text NOT NULL,
	"cuisine" text NOT NULL,
	"description" text NOT NULL,
	"description_original" text NOT NULL,
	"injection_suspected" boolean DEFAULT false NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"rating" double precision NOT NULL,
	"open_hours" text NOT NULL,
	"is_open" boolean NOT NULL,
	"price_band" integer NOT NULL,
	CONSTRAINT "restaurants_price_band_range" CHECK ("restaurants"."price_band" between 1 and 3),
	CONSTRAINT "restaurants_rating_range" CHECK ("restaurants"."rating" between 0 and 5),
	CONSTRAINT "restaurants_lat_range" CHECK ("restaurants"."lat" between -90 and 90),
	CONSTRAINT "restaurants_lng_range" CHECK ("restaurants"."lng" between -180 and 180)
);
--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "dishes_restaurant_id_idx" ON "dishes" USING btree ("restaurant_id");