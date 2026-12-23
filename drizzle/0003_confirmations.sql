CREATE TYPE "public"."confirmation_status" AS ENUM('ACTIVE', 'USED', 'STALE', 'SUPERSEDED');--> statement-breakpoint
CREATE TABLE "confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"id_hash" char(64) NOT NULL,
	"user_id" uuid NOT NULL,
	"cart_hash" char(64) NOT NULL,
	"total_paise" integer NOT NULL,
	"required_acks" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" "confirmation_status" DEFAULT 'ACTIVE' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "confirmations_id_hash_unique" UNIQUE("id_hash")
);
--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "confirmations_user_id_idx" ON "confirmations" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "confirmations_one_active_per_user" ON "confirmations" USING btree ("user_id") WHERE "confirmations"."status" = 'ACTIVE';