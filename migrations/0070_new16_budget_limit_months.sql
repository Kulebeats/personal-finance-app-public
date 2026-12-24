ALTER TABLE "budgets" ADD COLUMN "created_month" date;--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "limit_since_month" date;--> statement-breakpoint
-- Existing rows: a stored timestamp means UTC. Its month on the household's
-- calendar is known when it is the same in every zone (UTC-12 to UTC+14), or when
-- the household never set a zone, which reads as UTC. Only the owner's calendar
-- setting writes the zone, and it audits every change, the first one included. A
-- household that has a zone was therefore UTC before some moment that no row can
-- prove, so its other months stay null and readers treat them as unknown.
UPDATE "budgets" AS b
SET "created_month" = CASE
      WHEN z."never_set" OR date_trunc('month', b."created_at" - interval '12 hours') = date_trunc('month', b."created_at" + interval '14 hours')
        THEN date_trunc('month', b."created_at")::date END,
    "limit_since_month" = CASE WHEN b."amount" IS NOT NULL THEN CASE
      WHEN z."never_set" OR date_trunc('month', b."updated_at" - interval '12 hours') = date_trunc('month', b."updated_at" + interval '14 hours')
        THEN date_trunc('month', b."updated_at")::date END END
FROM (
  SELECT h."id" AS household_id,
         nullif(h."time_zone", '') IS NULL AND NOT EXISTS (SELECT 1 FROM "audit_logs" a
           WHERE a."household_id" = h."id" AND a."action" = 'UPDATE' AND a."entity_type" = 'household_preferences'
             AND a."details" #> '{newValue,timeZone}' IS NOT NULL) AS "never_set"
  FROM "households" h
) AS z
WHERE z.household_id = b."household_id" AND b."created_month" IS NULL AND b."limit_since_month" IS NULL;
