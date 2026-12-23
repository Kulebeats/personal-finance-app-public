-- FIN-06: a refund (income) linked to the expense it reverses. No backfill: every existing row stays unlinked.
CREATE TABLE "transaction_refund_links" (
	"refund_transaction_id" uuid PRIMARY KEY NOT NULL,
	"original_transaction_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"linked_by" uuid,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_transaction_refund_links_distinct" CHECK ("transaction_refund_links"."refund_transaction_id" <> "transaction_refund_links"."original_transaction_id")
);
--> statement-breakpoint
ALTER TABLE "transaction_refund_links" ADD CONSTRAINT "transaction_refund_links_refund_fk" FOREIGN KEY ("household_id","refund_transaction_id") REFERENCES "public"."transactions"("household_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_refund_links" ADD CONSTRAINT "transaction_refund_links_original_fk" FOREIGN KEY ("household_id","original_transaction_id") REFERENCES "public"."transactions"("household_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_refund_links" ADD CONSTRAINT "transaction_refund_links_linked_by_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_transaction_refund_links_original" ON "transaction_refund_links" USING btree ("original_transaction_id","household_id");--> statement-breakpoint
-- A link changes which rows a Budget Comparison export nets, without changing
-- any transaction column that 0066 watches. The row carries its household, so
-- the 0066 observer reads it directly and takes no lock on either transaction.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.transaction_refund_links
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.transaction_refund_links
FOR EACH ROW
WHEN (
  ROW(OLD.refund_transaction_id, OLD.original_transaction_id, OLD.household_id)
    IS DISTINCT FROM
  ROW(NEW.refund_transaction_id, NEW.original_transaction_id, NEW.household_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
