import { sql, type SQL } from "drizzle-orm";
import { transactionRefundLinks, transactions, transactionSplits } from "@shared/schema";

export type LinkedRefundReader = {
  /** The reader's own audience: a live row this viewer may see. */
  visible: SQL | undefined;
  /** The reader's spend predicates apart from type and date. */
  counted: SQL | undefined;
  /** A refund must be due, even though the allocation uses the original's date. */
  recognitionDate: string;
};

/**
 * FIN-06: net refunds linked to a visible expense out of that expense.
 *
 * Place these CTEs directly after a `visible_parents` CTE that has `id`. They
 * give each viewer only what that viewer can see on both sides of a link:
 *
 * - `counted_refunds`: the posted refunds of each visible original.
 * - `refund_credits`: their sum per original. It is NaN when a refund cannot
 *   reduce the original (another currency, a non-positive amount) or when they
 *   exceed it together, so the reader's own amount guards refuse the figure.
 *   The whole original is judged here, before it is shared across splits: a
 *   reader that keeps one split cannot see a shortfall that lands in another.
 * - `split_credits`: that sum shared across the original's splits in proportion.
 *   Cumulative rounding makes the shares add up to the refund exactly.
 * - `linked_refunds`: refunds whose original this viewer can see. They stay
 *   out of income even when the linked expense has yet to reach its own date.
 *   A linked row that is itself an expense is no refund, so it stays in spend.
 *
 * Both predicates name the unaliased `transactions` table.
 */
export function linkedRefundCtes({ visible, counted, recognitionDate }: LinkedRefundReader): SQL {
  return sql`counted_refunds as (
    select o.id as parent_id,o.amount as original_amount,o.currency as original_currency,
      ${transactions.id} as refund_id,${transactions.accountId} as account_id,
      ${transactions.amount} as amount,${transactions.currency} as currency
    from visible_parents p inner join ${transactions} o on o.id=p.id and o.type='expense'
      inner join ${transactionRefundLinks} l on l.original_transaction_id=o.id
      inner join ${transactions} on ${transactions.id}=l.refund_transaction_id
    where ${counted} and ${transactions.type}='income' and ${transactions.date} <= ${recognitionDate}::date
  ), refund_credits as (
    select parent_id,original_amount,case when original_amount<=0 or sum(amount)>original_amount
        or bool_or(amount<=0 or currency is distinct from original_currency)
      then 'NaN'::numeric else sum(amount) end as amount
    from counted_refunds group by parent_id,original_amount
  ), split_running as (
    select s.id,c.amount as credit,c.original_amount,s.amount,
      sum(s.amount) over (partition by s.transaction_id order by s.display_order,s.id rows unbounded preceding) as running
    from refund_credits c inner join ${transactionSplits} s on s.transaction_id=c.parent_id
  ), split_credits as (
    select id as split_id,coalesce(round(credit*running/nullif(original_amount,0),2)
      -round(credit*(running-amount)/nullif(original_amount,0),2),'NaN'::numeric) as amount
    from split_running
  ), linked_refunds as (
    select l.refund_transaction_id as id from ${transactionRefundLinks} l
      inner join ${transactions} on ${transactions.id}=l.original_transaction_id
      inner join ${transactions} refund on refund.id=l.refund_transaction_id and refund.type='income'
    where ${visible} and ${transactions.type}='expense'
  )`;
}
