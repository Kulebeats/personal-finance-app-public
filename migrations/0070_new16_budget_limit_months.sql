ALTER TABLE "budgets" ADD COLUMN "created_month" date;--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "limit_since_month" date;--> statement-breakpoint
-- Existing rows: a stored timestamp means UTC. Its month on the household's
-- calendar is known when it is the same in every zone (UTC-12 to UTC+14), or when
-- the household has no audited zone change at all, so that today's zone (UTC when
-- none is set) is the one that applied. Only the owner's calendar setting changes
-- it, and each change is audited in the same transaction, the first one included;
-- this statement reads both in one snapshot. An audit row carries the time its
-- transaction began, so it cannot prove that a change came before a timestamp:
-- any change, however old, leaves the month null, and readers then treat it as
-- unknown.
UPDATE "budgets" AS b
SET "created_month" = CASE
      WHEN date_trunc('month', b."created_at" - interval '12 hours') = date_trunc('month', b."created_at" + interval '14 hours')
        THEN date_trunc('month', b."created_at")::date
      WHEN z."has_changed" THEN NULL
      ELSE date_trunc('month', (b."created_at" AT TIME ZONE 'UTC') AT TIME ZONE z."zone")::date END,
    "limit_since_month" = CASE WHEN b."amount" IS NULL THEN NULL ELSE CASE
      WHEN date_trunc('month', b."updated_at" - interval '12 hours') = date_trunc('month', b."updated_at" + interval '14 hours')
        THEN date_trunc('month', b."updated_at")::date
      WHEN z."has_changed" THEN NULL
      ELSE date_trunc('month', (b."updated_at" AT TIME ZONE 'UTC') AT TIME ZONE z."zone")::date END END
FROM (
  SELECT h."id" AS household_id,
         -- An unknown zone name gives null, and so does the month worked out from it.
         CASE WHEN nullif(h."time_zone", '') IS NULL THEN 'UTC' ELSE t."name" END AS "zone",
         EXISTS (SELECT 1 FROM "audit_logs" a
          WHERE a."household_id" = h."id" AND a."action" = 'UPDATE' AND a."entity_type" = 'household_preferences'
            AND a."details" #> '{newValue,timeZone}' IS NOT NULL) AS "has_changed"
  FROM "households" h
  LEFT JOIN pg_timezone_names t ON lower(t."name") = lower(h."time_zone")
) AS z
WHERE z.household_id = b."household_id" AND b."created_month" IS NULL AND b."limit_since_month" IS NULL;
