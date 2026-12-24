CREATE TABLE "weekly_recap_period_captures" (
	"recipient_user_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"reporting_currency" varchar(3) NOT NULL,
	"sections" jsonb NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "weekly_recap_period_captures_pk" PRIMARY KEY("recipient_user_id","household_id","period_start","period_end","version"),
	CONSTRAINT "chk_weekly_recap_capture_period" CHECK (isfinite("weekly_recap_period_captures"."period_start") AND isfinite("weekly_recap_period_captures"."period_end") AND "weekly_recap_period_captures"."period_end" = "weekly_recap_period_captures"."period_start" + 6),
	CONSTRAINT "chk_weekly_recap_capture_version" CHECK ("weekly_recap_period_captures"."version" = 1),
	CONSTRAINT "chk_weekly_recap_capture_currency" CHECK ("weekly_recap_period_captures"."reporting_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "chk_weekly_recap_capture_sections" CHECK (
    jsonb_typeof("weekly_recap_period_captures"."sections") = 'object'
    AND jsonb_typeof("weekly_recap_period_captures"."sections"->'netWorth') IS NOT DISTINCT FROM 'object'
    AND jsonb_typeof("weekly_recap_period_captures"."sections"->'spending') IS NOT DISTINCT FROM 'object')
);
--> statement-breakpoint
ALTER TABLE "weekly_recap_period_captures" ADD CONSTRAINT "weekly_recap_period_captures_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_recap_period_captures" ADD CONSTRAINT "weekly_recap_period_captures_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_weekly_recap_period_captures_household" ON "weekly_recap_period_captures" USING btree ("household_id");