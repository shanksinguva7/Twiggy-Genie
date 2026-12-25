CREATE TYPE "public"."genie_state" AS ENUM('BROWSING', 'BUILDING_CART', 'AWAITING_CONFIRMATION');--> statement-breakpoint
CREATE TABLE "genie_conversations" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"state" "genie_state" DEFAULT 'BROWSING' NOT NULL,
	"pending_confirmation_id" text,
	"pending_preview" jsonb,
	"history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"seen_dishes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "genie_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "genie_conversations" ADD CONSTRAINT "genie_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genie_messages" ADD CONSTRAINT "genie_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "genie_messages_user_id_created_at_idx" ON "genie_messages" USING btree ("user_id","created_at");