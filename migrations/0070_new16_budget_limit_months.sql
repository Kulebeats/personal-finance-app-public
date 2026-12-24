ALTER TABLE "budgets" ADD COLUMN "created_month" date;--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "limit_since_month" date;--> statement-breakpoint
-- Existing rows: read the stored timestamps as UTC, then take the month on the
-- household's calendar. A household with no zone is UTC; an unknown zone name
-- leaves the row null, and readers then use the timestamps as before.
UPDATE "budgets" AS b
SET "created_month" = date_trunc('month', (b."created_at" AT TIME ZONE 'UTC') AT TIME ZONE z."zone")::date,
    "limit_since_month" = CASE WHEN b."amount" IS NULL THEN NULL
      ELSE date_trunc('month', (b."updated_at" AT TIME ZONE 'UTC') AT TIME ZONE z."zone")::date END
FROM (
  SELECT h."id" AS household_id,
         CASE WHEN nullif(h."time_zone", '') IS NULL THEN 'UTC' ELSE t."name" END AS "zone"
  FROM "households" h
  LEFT JOIN pg_timezone_names t ON lower(t."name") = lower(h."time_zone")
) AS z
WHERE z.household_id = b."household_id" AND z."zone" IS NOT NULL AND b."created_month" IS NULL;
