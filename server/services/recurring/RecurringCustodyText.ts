import { sql, type SQL } from "drizzle-orm";
import { accounts, recurringTransactions, transactions } from "@shared/schema";
import type { HouseholdContext } from "../../middleware/householdGuard";
import type { TransactionType } from "../../utils/withTransaction";
import { custodyVisible, qualified } from "../grz/instrumentIdentity";
import { GRZ_COUPON_CASH_DESCRIPTION, GRZ_TBILL_INTEREST_DESCRIPTION, WITHHELD_EXPENSE_NAME, WITHHELD_INCOME_NAME } from "../grz/cashLabels";

type CustodyCheck = (custodyAccountId: SQL) => SQL;
type CopiedField = "name" | "notes" | "merchantId";

/** Everyone on the destination account reads the ledger, so its text needs shared custody. */
const sharedCustody: CustodyCheck = custody => sql`exists (select 1 from ${accounts} custody_account
  where custody_account.id = ${custody} and custody_account.household_id = origin_cash.household_id
    and custody_account.deleted_at is null and custody_account.is_private = false)`;
/** Matches GRZ income whatever its custody is today. */
const noCustody: CustodyCheck = () => sql`false`;

/** `origin_cash` is GRZ income from a holding whose custody fails the check. */
function incomeOfUnreadableCustody(custodyReadable: CustodyCheck): SQL {
  return sql`(((exists (select 1 from transaction_create_owner_intents origin_intent
          where origin_intent.transaction_id = origin_cash.id and origin_intent.operation = 'grz_coupon')
        or exists (select 1 from grz_bond_payments origin_payment
          where origin_payment.income_transaction_id = origin_cash.id and origin_payment.payment_type = 'coupon'))
      and not exists (select 1 from grz_bond_payments origin_payment
        join grz_bonds origin_bond on origin_bond.id = origin_payment.bond_id
        where origin_payment.income_transaction_id = origin_cash.id and origin_payment.payment_type = 'coupon'
          and origin_bond.household_id = origin_cash.household_id and ${custodyReadable(sql`origin_bond.account_id`)}))
    or exists (select 1 from grz_tbills origin_bill
      where origin_bill.maturity_income_tx_id = origin_cash.id and origin_bill.household_id = origin_cash.household_id
        and not ${custodyReadable(sql`origin_bill.account_id`)}))`;
}

/** History entry of the rule's birth. Its text never changes, unlike the cash row it was copied from. */
const bornOf = (ruleId: SQL) => sql`from recurring_transaction_history born
  where born.recurring_transaction_id = ${ruleId} and born.action = 'created'`;

/**
 * The rows a rule was made from: those linked in the same transaction as its `created`
 * entry. A row linked later was not copied. With no `created` entry nothing proves that,
 * so every row the rule was linked to counts. Deleting a rule deletes its history but not
 * its CREATE audit, which names the row it was made from.
 */
function birthRows(ruleId: SQL): SQL {
  return sql`(select origin_entry.linked_transaction_id as id from recurring_transaction_history origin_entry
      where origin_entry.recurring_transaction_id = ${ruleId} and origin_entry.linked_transaction_id is not null
        and (not exists (select 1 ${bornOf(ruleId)}) or (origin_entry.action = 'linked'
          and exists (select 1 ${bornOf(ruleId)} and born.created_at = origin_entry.created_at)))
    union select origin_link.transaction_id from recurring_transaction_links origin_link
      where origin_link.recurring_transaction_id = ${ruleId} and not exists (select 1 ${bornOf(ruleId)})
    union select (made.details->'newValue'->>'transactionId')::uuid from audit_logs made
      where made.entity_type = 'recurring_rule' and made.entity_id = ${ruleId} and made.action = 'CREATE'
        and made.details->'newValue'->>'source' = 'transaction')`;
}

/**
 * Rows a deleted suggested rule may have been made from, when neither the rule's history
 * nor the posting (`step`) recorded them. The rule could read any account, so every GRZ
 * income the household had by then counts: an unknown origin is never taken as none.
 * The posting's own type proves nothing: an income rule can be edited into an expense, and
 * older releases could lose the edit's audit.
 */
function possibleRows(): SQL {
  const ruleId = sql`(step.details->>'recurringTransactionId')::uuid`;
  return sql`(select origin_cash.id from audit_logs made
      join transactions origin_cash on origin_cash.household_id = made.household_id and origin_cash.created_at <= made.created_at
    where made.entity_type = 'recurring_rule' and made.entity_id = ${ruleId} and made.action = 'CREATE'
      and made.details->'newValue'->>'pattern' = 'true' and not (step.details ? 'copiedFromCash')
      and not exists (select 1 ${bornOf(ruleId)})
      and ${incomeOfUnreadableCustody(noCustody)})`;
}

/**
 * The given rows and every row their text can come from. A rule may be made from another
 * rule's posting, so each posting is followed back through its own CREATE audit.
 */
function ancestryOf(rows: SQL): SQL {
  return sql`(with recursive ancestry(id) as (
      select first_row.id from ${rows} first_row
      union select earlier.id from ancestry
        join audit_logs step on step.entity_type = 'transaction' and step.entity_id = ancestry.id
          and step.action = 'CREATE' and step.details->>'reason' = 'recurring_materialization'
        cross join lateral (select step_row.id from ${birthRows(sql`(step.details->>'recurringTransactionId')::uuid`)} step_row
          union select possible.id from ${possibleRows()} possible
          union select kept.id::uuid from jsonb_array_elements_text(coalesce(step.details->'copiedFromCash', '[]'::jsonb)) kept(id)) earlier)
    select id from ancestry)`;
}
const sourceRows = (ruleId: SQL) => ancestryOf(birthRows(ruleId));

/** The rule was born under the generic label with no copied notes, so it carries nothing. */
function bornGeneric(ruleId: SQL): SQL {
  const labels = sql`(lower(${GRZ_COUPON_CASH_DESCRIPTION}), lower(${GRZ_TBILL_INTEREST_DESCRIPTION}), lower(${WITHHELD_INCOME_NAME}), lower(${WITHHELD_EXPENSE_NAME}))`;
  return sql`exists (select 1 ${bornOf(ruleId)} and lower(born.new_state->>'name') in ${labels}
    and (born.new_state->>'notes' is null or lower(born.new_state->>'notes') in ${labels} or ${notesWritten(ruleId)}))`;
}

/** The author typed the rule's notes instead of keeping the cash row's. Recorded at birth; older rules have no record. */
function notesWritten(ruleId: SQL): SQL {
  return sql`exists (select 1 from recurring_transaction_history written
    where written.recurring_transaction_id = ${ruleId} and written.action = 'linked'
      and written.created_at = born.created_at and written.new_state->>'notesWritten' = 'true')`;
}

/**
 * FIN-01: a rule made from GRZ income copies that cash row's name and notes, and its
 * history keeps the copy, so the rule carries the holding's name after custody turns
 * private. True when such a copy came from a holding whose custody fails the check.
 */
function copiedFromCustody(custodyReadable: CustodyCheck): SQL<boolean> {
  const ruleId = qualified(recurringTransactions.id);
  return sql<boolean>`(not ${bornGeneric(ruleId)} and exists (select 1 from ${sourceRows(ruleId)} source
    join transactions origin_cash on origin_cash.id = source.id
    where origin_cash.household_id = ${qualified(recurringTransactions.householdId)}
      and ${incomeOfUnreadableCustody(custodyReadable)}))`;
}

/** The rule carries a holding's text this reader may not see: withhold the rule, its history and its notices. */
export function carriesHiddenCustodyText(actor: HouseholdContext): SQL<boolean> {
  return copiedFromCustody(custody => custodyVisible(custody, actor));
}

/** Whether a posting made from this rule must not repeat its text on the shared ledger. */
export async function postingTextWithheld(tx: TransactionType, ruleId: string): Promise<boolean> {
  const [row] = await tx.select({ id: recurringTransactions.id }).from(recurringTransactions)
    .where(sql`${recurringTransactions.id} = ${ruleId} and ${copiedFromCustody(sharedCustody)}`).limit(1);
  return row !== undefined;
}

/** The GRZ cash a rule copied its text from. Kept on each posting's audit so the origin outlives the rule. */
export async function copiedCashIds(tx: TransactionType, ruleId: string): Promise<string[]> {
  const rule = sql`${ruleId}::uuid`;
  const result = await tx.execute<{ id: string }>(sql`select origin_cash.id from ${sourceRows(rule)} source
    join transactions origin_cash on origin_cash.id = source.id
    where not ${bornGeneric(rule)} and ${incomeOfUnreadableCustody(noCustody)} order by origin_cash.id`);
  return result.rows.map(({ id }) => id);
}

/** Words that name no holding: the coupon and bill templates, and joining words. */
const PLAIN_WORDS = ["a", "an", "and", "auto", "bill", "bond", "coupon", "credit", "face", "for", "from", "gross", "grz", "in", "income",
  "interest", "matured", "maturity", "my", "net", "of", "on", "our", "payment", "payout", "purchase", "recurring", "t", "tax", "the", "to", "transaction", "wht", "zmw"];
const WORDS_SEPARATOR = "[^[:alnum:]]+";

/**
 * Whether a booked field still tells a reader what the rule was born with. Compared with
 * the birth entry, never with the cash row as it reads today. One telling word is enough,
 * so a partly edited copy stays withheld; text sharing none is the member's own.
 */
function stillCopied(field: CopiedField, ruleId: SQL): SQL {
  if (field === "merchantId") return sql`${qualified(transactions.merchantId)}::text = born.new_state->>'merchantId'`;
  const value = sql`lower(${qualified(field === "name" ? transactions.name : transactions.notes)})`;
  const bornName = sql`lower(coalesce(born.new_state->>'name', ''))`;
  const bornNotes = sql`case when ${notesWritten(ruleId)} then '' else lower(coalesce(born.new_state->>'notes', '')) end`;
  return sql`((${bornName} <> '' and strpos(${value}, ${bornName}) > 0)
    or (${bornNotes} <> '' and strpos(${value}, ${bornNotes}) > 0)
    or exists (select 1 from regexp_split_to_table(${bornName} || ' ' || ${bornNotes}, ${WORDS_SEPARATOR}) word
      where word <> '' and word !~ '^[0-9]{1,2}$' and word not in (${sql.join(PLAIN_WORDS.map(word => sql`${word}`), sql`, `)})
        and word = any(regexp_split_to_array(${value}, ${WORDS_SEPARATOR}))))`;
}

/**
 * A scheduled posting that repeats a holding's text. The posting's own CREATE audit names
 * its rule and the cash the text came from, so this holds after an unlink. Where the rule
 * itself is gone its birth text cannot be compared, and the whole copy is withheld.
 */
function scheduledCopy(custodyReadable: CustodyCheck, field?: CopiedField): SQL<boolean> {
  const id = qualified(transactions.id);
  const posted = sql`from audit_logs posted where posted.entity_type = 'transaction' and posted.entity_id = ${id}
    and posted.action = 'CREATE' and posted.details->>'reason' = 'recurring_materialization'`;
  const ruleGone = sql`not exists (select 1 from recurring_transactions kept_rule where kept_rule.id::text in
    (select posted.details->>'recurringTransactionId' ${posted}))`;
  const originRule = sql`origin_rule.id`;
  const fieldHeld = field ? sql`and (not exists (select 1 ${bornOf(originRule)})
    or exists (select 1 ${bornOf(originRule)} and ${stillCopied(field, originRule)}))` : sql``;
  return sql<boolean>`(${qualified(transactions.source)} = 'recurring' and (
    exists (select 1 from recurring_transactions origin_rule
      where origin_rule.household_id = ${qualified(transactions.householdId)}
        and (origin_rule.id = ${qualified(transactions.recurringTransactionId)}
          or origin_rule.id::text in (select posted.details->>'recurringTransactionId' ${posted}))
        and not ${bornGeneric(originRule)} ${fieldHeld}
        and exists (select 1 from ${sourceRows(originRule)} source join transactions origin_cash on origin_cash.id = source.id
          where origin_cash.household_id = origin_rule.household_id and origin_cash.id <> ${id}
            and ${incomeOfUnreadableCustody(custodyReadable)}))
    or (${ruleGone} and exists (select 1 from ${ancestryOf(sql`(select ${id} as id)`)} source
      join transactions origin_cash on origin_cash.id = source.id
      where origin_cash.household_id = ${qualified(transactions.householdId)} and origin_cash.id <> ${id}
        and ${incomeOfUnreadableCustody(custodyReadable)}))))`;
}

/**
 * FIN-01: this booked posting's field repeats a holding whose custody is no longer shared.
 * With no field, the posting came from such a holding, whatever its text says today.
 */
export function withheldScheduledCopy(field?: CopiedField): SQL<boolean> {
  return scheduledCopy(sharedCustody, field);
}

/** The posting repeats a holding's text, whatever the custody is today. */
export function identifiedScheduledCopy(): SQL<boolean> {
  return scheduledCopy(noCustody);
}
