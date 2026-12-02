-- Current-source fence for aggregate CSV publication.
-- The pending queue drains before commit and has no household FK, so staging takes no household lock.
CREATE TABLE "public"."report_export_visibility_pending" (
	"xact_id" text NOT NULL,
	"household_id" uuid NOT NULL,
	CONSTRAINT "report_export_visibility_pending_identity" PRIMARY KEY("xact_id","household_id")
);
--> statement-breakpoint
CREATE TABLE "public"."report_export_visibility_revisions" (
	"household_id" uuid PRIMARY KEY NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "report_export_visibility_revision_nonnegative" CHECK ("report_export_visibility_revisions"."revision" >= 0)
);
--> statement-breakpoint
ALTER TABLE "public"."report_export_visibility_revisions" ADD CONSTRAINT "report_export_visibility_revision_household_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON TABLE public.report_export_visibility_revisions, public.report_export_visibility_pending FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.initialize_report_export_visibility_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
BEGIN
  INSERT INTO public.report_export_visibility_revisions (household_id) VALUES (NEW.id);
  RETURN NULL;
END;
$body$;
--> statement-breakpoint
CREATE TRIGGER initialize_report_export_visibility_revision
AFTER INSERT ON public.households
FOR EACH ROW EXECUTE FUNCTION public.initialize_report_export_visibility_revision();
--> statement-breakpoint
INSERT INTO public.report_export_visibility_revisions (household_id)
SELECT id FROM public.households;
--> statement-breakpoint
CREATE FUNCTION public.read_report_export_visibility_revision(target_household uuid, hold_revision boolean)
RETURNS bigint LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  current_revision bigint;
BEGIN
  IF hold_revision THEN
    SELECT r.revision INTO current_revision
    FROM public.report_export_visibility_revisions r
    WHERE r.household_id = target_household
    FOR SHARE NOWAIT;
  ELSE
    SELECT r.revision INTO current_revision
    FROM public.report_export_visibility_revisions r
    WHERE r.household_id = target_household;
  END IF;
  RETURN current_revision;
END;
$body$;
--> statement-breakpoint
CREATE FUNCTION public.queue_report_export_visibility(target_households uuid[]) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $body$
  INSERT INTO public.report_export_visibility_pending (xact_id, household_id)
  SELECT pg_catalog.pg_current_xact_id()::text, target.id
  FROM pg_catalog.unnest(target_households) AS target(id)
  WHERE target.id IS NOT NULL
  ON CONFLICT (xact_id, household_id) DO NOTHING;
$body$;
--> statement-breakpoint
CREATE FUNCTION public.flush_report_export_visibility() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  current_xact text := pg_catalog.pg_current_xact_id()::text;
  target_household uuid;
BEGIN
  IF NEW.xact_id IS DISTINCT FROM current_xact THEN
    RAISE EXCEPTION 'Report source visibility is unavailable' USING ERRCODE = '23514';
  END IF;

  -- The first deferred event drains all scopes. Later events find no work.
  -- Ordinary writers finish their watched statements before this phase.
  -- Existing deferred GRZ/SIP guards validate their writes in the same commit.
  -- Publication takes the revision NOWAIT after locking its own authority.
  FOR target_household IN
    SELECT p.household_id
    FROM public.report_export_visibility_pending p
    WHERE p.xact_id = current_xact
    ORDER BY p.household_id
  LOOP
    UPDATE public.report_export_visibility_revisions r
    SET revision = r.revision + 1
    WHERE r.household_id = target_household;

    IF NOT FOUND THEN
      IF EXISTS (SELECT 1 FROM public.households h WHERE h.id = target_household) THEN
        RAISE EXCEPTION 'Report source visibility is unavailable' USING ERRCODE = '23514';
      END IF;
    END IF;
  END LOOP;

  DELETE FROM public.report_export_visibility_pending p WHERE p.xact_id = current_xact;
  RETURN NULL;
END;
$body$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER flush_report_export_visibility
AFTER INSERT ON public.report_export_visibility_pending
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.flush_report_export_visibility();
--> statement-breakpoint
CREATE FUNCTION public.observe_report_export_visibility() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  old_household uuid;
  new_household uuid;
BEGIN
  IF TG_TABLE_NAME = 'households' THEN
    PERFORM public.queue_report_export_visibility(ARRAY[OLD.id, NEW.id]);
    RETURN NULL;
  END IF;

  IF TG_OP <> 'INSERT' THEN
    old_household := OLD.household_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_household := NEW.household_id;
  END IF;

  PERFORM public.queue_report_export_visibility(ARRAY[old_household, new_household]);
  RETURN NULL;
END;
$body$;
--> statement-breakpoint
CREATE FUNCTION public.observe_report_export_visibility_child() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  parent_column text := TG_ARGV[0];
  old_parent uuid;
  new_parent uuid;
  affected_households uuid[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_parent := (pg_catalog.to_jsonb(OLD)->>parent_column)::uuid;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_parent := (pg_catalog.to_jsonb(NEW)->>parent_column)::uuid;
  END IF;

  -- Keep each observed parent in its current tenant until the child change commits.
  -- Do not wait behind a parent writer that may need this child row.
  CASE parent_column
    WHEN 'transaction_id' THEN
      SELECT ARRAY(
        SELECT t.household_id FROM public.transactions t
        WHERE t.id IN (old_parent, new_parent)
        ORDER BY t.id FOR SHARE NOWAIT
      ) INTO affected_households;
    WHEN 'budget_id' THEN
      SELECT ARRAY(
        SELECT b.household_id FROM public.budgets b
        WHERE b.id IN (old_parent, new_parent)
        ORDER BY b.id FOR SHARE NOWAIT
      ) INTO affected_households;
    WHEN 'bond_id' THEN
      SELECT ARRAY(
        SELECT b.household_id FROM public.grz_bonds b
        WHERE b.id IN (old_parent, new_parent)
        ORDER BY b.id FOR SHARE NOWAIT
      ) INTO affected_households;
    WHEN 'recurring_transaction_id' THEN
      SELECT ARRAY(
        SELECT r.household_id FROM public.recurring_transactions r
        WHERE r.id IN (old_parent, new_parent)
        ORDER BY r.id FOR SHARE NOWAIT
      ) INTO affected_households;
    ELSE
      RAISE EXCEPTION 'Report source visibility is unavailable' USING ERRCODE = '23514';
  END CASE;

  -- If a cascade already removed the parent, its own trigger queued the old scope.
  PERFORM public.queue_report_export_visibility(affected_households);
  RETURN NULL;
END;
$body$;
--> statement-breakpoint
-- Keep both tables and all helper entry points private by default.
-- For split-role operation, the trusted provisioner identifies the runtime
-- principal and, as the function owner, grants only the scalar reader:
-- GRANT EXECUTE ON FUNCTION public.read_report_export_visibility_revision(uuid, boolean) TO <approved runtime role>;
-- The runtime role must have no direct or inherited private table or internal
-- helper privileges, and cannot inherit or assume migration ownership. Check
-- effective grants, including any deployment defaults, and normal watched
-- writes before starting service. Restore must re-establish the same policy.
-- A same-owner developer migration does not exercise this split-role boundary.
REVOKE ALL ON FUNCTION
  public.initialize_report_export_visibility_revision(),
  public.read_report_export_visibility_revision(uuid, boolean),
  public.queue_report_export_visibility(uuid[]),
  public.flush_report_export_visibility(),
  public.observe_report_export_visibility(),
  public.observe_report_export_visibility_child()
FROM PUBLIC;
--> statement-breakpoint
-- Forecast rule eligibility reads the household calendar and denomination.
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.households
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.currency, OLD.time_zone)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.currency, NEW.time_zone)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
-- Account custody, source eligibility, debt classification and new private accounts.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.accounts
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.accounts
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.owner_user_id, OLD.is_private, OLD.deleted_at,
      OLD.hide_transactions, OLD.is_hidden, OLD.is_archived, OLD.exclude_from_net_worth, OLD.is_asset,
      OLD.currency)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.owner_user_id, NEW.is_private, NEW.deleted_at,
      NEW.hide_transactions, NEW.is_hidden, NEW.is_archived, NEW.exclude_from_net_worth, NEW.is_asset,
      NEW.currency)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
-- Cash inclusion, reverse links to same-household forecast rules and coupon
-- recognition. Ordinary amount/note edits are not changes here.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.transactions
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.transactions
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.account_id, OLD.owner_user_id, OLD.is_private, OLD.deleted_at,
      OLD.date, OLD.type, OLD.is_excluded_from_reports, OLD.is_pending, OLD.status, OLD.category_id,
      OLD.merchant_id, OLD.transfer_account_id, OLD.is_transfer_in, OLD.currency, OLD.idempotency_key,
      OLD.recurring_transaction_id)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.account_id, NEW.owner_user_id, NEW.is_private, NEW.deleted_at,
      NEW.date, NEW.type, NEW.is_excluded_from_reports, NEW.is_pending, NEW.status, NEW.category_id,
      NEW.merchant_id, NEW.transfer_account_id, NEW.is_transfer_in, NEW.currency, NEW.idempotency_key,
      NEW.recurring_transaction_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
-- Rule amount participates in denomination proof. Schedule and custody changes
-- can move sources in or out of the forecast without a new ordinary transaction.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.recurring_transactions
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.recurring_transactions
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.account_id, OLD.type, OLD.category_id, OLD.merchant_id,
      OLD.detection_method, OLD.is_active, OLD.is_paused, OLD.amount, OLD.frequency,
      OLD.interval_value, OLD.interval_unit, OLD.next_due_date, OLD.end_date)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.account_id, NEW.type, NEW.category_id, NEW.merchant_id,
      NEW.detection_method, NEW.is_active, NEW.is_paused, NEW.amount, NEW.frequency,
      NEW.interval_value, NEW.interval_unit, NEW.next_due_date, NEW.end_date)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.recurring_transaction_links
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility_child('recurring_transaction_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.recurring_transaction_links
FOR EACH ROW
WHEN (
  ROW(OLD.recurring_transaction_id, OLD.transaction_id)
    IS DISTINCT FROM
  ROW(NEW.recurring_transaction_id, NEW.transaction_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility_child('recurring_transaction_id');
--> statement-breakpoint
-- History states contain custody and source IDs, pattern origins and dated
-- denomination receipts. Receipt order affects which unit is proven.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.recurring_transaction_history
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility_child('recurring_transaction_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.recurring_transaction_history
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.recurring_transaction_id, OLD.action, OLD.linked_transaction_id,
      OLD.previous_state, OLD.new_state, OLD.created_at)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.recurring_transaction_id, NEW.action, NEW.linked_transaction_id,
      NEW.previous_state, NEW.new_state, NEW.created_at)
)
EXECUTE FUNCTION public.observe_report_export_visibility_child('recurring_transaction_id');
--> statement-breakpoint
-- Coupon reconciliation distinguishes posted GRZ cash from another sealed producer.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.transaction_create_owner_intents
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.transaction_create_owner_intents
FOR EACH ROW
WHEN (
  ROW(OLD.household_id, OLD.transaction_id, OLD.idempotency_key, OLD.operation, OLD.posting_confirmed)
    IS DISTINCT FROM
  ROW(NEW.household_id, NEW.transaction_id, NEW.idempotency_key, NEW.operation, NEW.posting_confirmed)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
-- Replacement is structural at row level, even when the writer only changes split amounts.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.transaction_splits
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility_child('transaction_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.transaction_splits
FOR EACH ROW
WHEN (
  ROW(OLD.transaction_id, OLD.category_id, OLD.merchant_id)
    IS DISTINCT FROM
  ROW(NEW.transaction_id, NEW.category_id, NEW.merchant_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility_child('transaction_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.transaction_tags
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility_child('transaction_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.transaction_tags
FOR EACH ROW
WHEN (
  ROW(OLD.transaction_id, OLD.tag_id)
    IS DISTINCT FROM
  ROW(NEW.transaction_id, NEW.tag_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility_child('transaction_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.tags
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.tags
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.merchants
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.merchants
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.category)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.category)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.categories
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.categories
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.group_id, OLD.deleted_at)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.group_id, NEW.deleted_at)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.category_groups
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.category_groups
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
-- Category plans and their denomination or availability. Changes to known amounts alone do not advance the revision.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.budgets
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.budgets
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.category_id, OLD.is_active, OLD.currency, (OLD.amount IS NULL))
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.category_id, NEW.is_active, NEW.currency, (NEW.amount IS NULL))
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.budget_periods
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility_child('budget_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.budget_periods
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.budget_id, OLD.start_date, OLD.end_date, OLD.currency)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.budget_id, NEW.start_date, NEW.end_date, NEW.currency)
)
EXECUTE FUNCTION public.observe_report_export_visibility_child('budget_id');
--> statement-breakpoint
-- Only standalone investment income contributes to cashflow.
CREATE TRIGGER report_visibility_insert
AFTER INSERT ON public.investment_transactions
FOR EACH ROW
WHEN (NEW.linked_transaction_id IS NULL AND NEW.type IN ('dividend', 'interest', 'coupon'))
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_delete
AFTER DELETE ON public.investment_transactions
FOR EACH ROW
WHEN (OLD.linked_transaction_id IS NULL AND OLD.type IN ('dividend', 'interest', 'coupon'))
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.investment_transactions
FOR EACH ROW
WHEN (
  ((OLD.linked_transaction_id IS NULL AND OLD.type IN ('dividend', 'interest', 'coupon'))
    OR (NEW.linked_transaction_id IS NULL AND NEW.type IN ('dividend', 'interest', 'coupon')))
  AND ROW(OLD.id, OLD.household_id, OLD.account_id, OLD.holding_id, OLD.type, OLD.transaction_date, OLD.currency,
      OLD.linked_transaction_id)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.account_id, NEW.holding_id, NEW.type, NEW.transaction_date, NEW.currency,
      NEW.linked_transaction_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.holdings
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.holdings
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.account_id, OLD.security_id)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.account_id, NEW.security_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_insert
AFTER INSERT ON public.pension_holdings
FOR EACH ROW
WHEN (NEW.account_id IS NOT NULL)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_delete
AFTER DELETE ON public.pension_holdings
FOR EACH ROW
WHEN (OLD.account_id IS NOT NULL)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.pension_holdings
FOR EACH ROW
WHEN (
  ((OLD.account_id IS NOT NULL)
    OR (NEW.account_id IS NOT NULL))
  AND ROW(OLD.id, OLD.household_id, OLD.account_id)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.account_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_insert
AFTER INSERT ON public.grz_tbills
FOR EACH ROW
WHEN (NEW.account_id IS NOT NULL AND NEW.status IN ('active', 'awaiting_receipt'))
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_delete
AFTER DELETE ON public.grz_tbills
FOR EACH ROW
WHEN (OLD.account_id IS NOT NULL AND OLD.status IN ('active', 'awaiting_receipt'))
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.grz_tbills
FOR EACH ROW
WHEN (
  ((OLD.account_id IS NOT NULL AND OLD.status IN ('active', 'awaiting_receipt'))
    OR (NEW.account_id IS NOT NULL AND NEW.status IN ('active', 'awaiting_receipt')))
  AND ROW(OLD.id, OLD.household_id, OLD.account_id, OLD.status, (OLD.maturity_net_proceeds IS NULL))
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.account_id, NEW.status, (NEW.maturity_net_proceeds IS NULL))
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_insert
AFTER INSERT ON public.grz_bonds
FOR EACH ROW
WHEN (NEW.account_id IS NOT NULL AND NEW.status = 'active')
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_delete
AFTER DELETE ON public.grz_bonds
FOR EACH ROW
WHEN (OLD.account_id IS NOT NULL AND OLD.status = 'active')
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.grz_bonds
FOR EACH ROW
WHEN (
  ((OLD.account_id IS NOT NULL AND OLD.status = 'active')
    OR (NEW.account_id IS NOT NULL AND NEW.status = 'active'))
  AND ROW(OLD.id, OLD.household_id, OLD.account_id, OLD.status, OLD.isin, OLD.face_value,
      OLD.purchase_date, OLD.maturity_date)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.account_id, NEW.status, NEW.isin, NEW.face_value,
      NEW.purchase_date, NEW.maturity_date)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
-- The selected market proof compares the complete coupon state, including its receipt links.
CREATE TRIGGER report_visibility_insert
AFTER INSERT ON public.grz_bond_payments
FOR EACH ROW
WHEN (NEW.payment_type = 'coupon')
EXECUTE FUNCTION public.observe_report_export_visibility_child('bond_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_delete
AFTER DELETE ON public.grz_bond_payments
FOR EACH ROW
WHEN (OLD.payment_type = 'coupon')
EXECUTE FUNCTION public.observe_report_export_visibility_child('bond_id');
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.grz_bond_payments
FOR EACH ROW
WHEN (
  ((OLD.payment_type = 'coupon')
    OR (NEW.payment_type = 'coupon'))
  AND ROW(OLD.id, OLD.bond_id, OLD.payment_type, OLD.payment_date, OLD.gross_amount, OLD.withholding_tax,
      OLD.net_amount, OLD.status, OLD.actual_payment_date, OLD.income_transaction_id,
      OLD.investment_transaction_id)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.bond_id, NEW.payment_type, NEW.payment_date, NEW.gross_amount, NEW.withholding_tax,
      NEW.net_amount, NEW.status, NEW.actual_payment_date, NEW.income_transaction_id,
      NEW.investment_transaction_id)
)
EXECUTE FUNCTION public.observe_report_export_visibility_child('bond_id');
--> statement-breakpoint
-- Valuation evidence updates are already forbidden. Insertion selects a new proof; erasure can delete it.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.grz_bond_valuations
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
-- Observe final provenance after the legacy BEFORE guard, which may withdraw it during an amount edit.
CREATE TRIGGER report_visibility_lifecycle
AFTER INSERT OR DELETE ON public.net_worth_snapshots
FOR EACH ROW
EXECUTE FUNCTION public.observe_report_export_visibility();
--> statement-breakpoint
CREATE TRIGGER report_visibility_update
AFTER UPDATE ON public.net_worth_snapshots
FOR EACH ROW
WHEN (
  ROW(OLD.id, OLD.household_id, OLD.date, OLD.currency, OLD.provenance, OLD.account_balances,
      OLD.total_assets, OLD.total_liabilities, OLD.net_worth)
    IS DISTINCT FROM
  ROW(NEW.id, NEW.household_id, NEW.date, NEW.currency, NEW.provenance, NEW.account_balances,
      NEW.total_assets, NEW.total_liabilities, NEW.net_worth)
)
EXECUTE FUNCTION public.observe_report_export_visibility();
