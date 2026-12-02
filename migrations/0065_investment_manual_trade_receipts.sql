CREATE TABLE "investment_manual_trade_receipts" (
	"household_id" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"request_version" smallint NOT NULL,
	"request_digest" varchar(64) NOT NULL,
	"result_digest" varchar(64) NOT NULL,
	"trade_id" uuid NOT NULL,
	CONSTRAINT "investment_manual_trade_receipt_identity" PRIMARY KEY("household_id","actor_user_id","idempotency_key"),
	CONSTRAINT "investment_manual_trade_receipt_valid" CHECK ("investment_manual_trade_receipts"."request_version"=1
    AND "investment_manual_trade_receipts"."request_digest" ~ '^[0-9a-f]{64}$' AND "investment_manual_trade_receipts"."result_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "investment_manual_trade_receipts" ADD CONSTRAINT "investment_manual_trade_receipt_household_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investment_manual_trade_receipts" ADD CONSTRAINT "investment_manual_trade_receipt_actor_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "investment_manual_trade_result_identity" ON "investment_manual_trade_receipts" USING btree ("trade_id");--> statement-breakpoint
CREATE INDEX "investment_manual_trade_receipt_actor_idx" ON "investment_manual_trade_receipts" USING btree ("actor_user_id","household_id");
--> statement-breakpoint
CREATE FUNCTION public.guard_investment_manual_trade_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog, pg_temp AS $body$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Manual trade operation evidence cannot be truncated' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' AND (NOT EXISTS (SELECT 1 FROM public.households WHERE id=OLD.household_id)
    OR NOT EXISTS (SELECT 1 FROM public.users WHERE id=OLD.actor_user_id)
    OR EXISTS (SELECT 1 FROM public.users WHERE id=OLD.actor_user_id AND erased_at IS NOT NULL)) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Manual trade operation evidence is immutable' USING ERRCODE='23514';
END
$body$;
--> statement-breakpoint
CREATE TRIGGER guard_investment_manual_trade_receipt BEFORE UPDATE OR DELETE ON public.investment_manual_trade_receipts
FOR EACH ROW EXECUTE FUNCTION public.guard_investment_manual_trade_receipt();
--> statement-breakpoint
CREATE TRIGGER investment_manual_trade_receipt_no_truncate BEFORE TRUNCATE ON public.investment_manual_trade_receipts
FOR EACH STATEMENT EXECUTE FUNCTION public.guard_investment_manual_trade_receipt();
