import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../../../db";
import { flowDebtRepayment, flowExpense, flowIncome, flowRowFilter } from "../flowClassification";

describe("report transfer classification", () => {
  it("requires a non-null counterpart in the transaction household before counting the leg", async () => {
    const home = randomUUID(), other = randomUUID();
    const bank = randomUUID(), secondBank = randomUUID(), card = randomUUID();
    const foreignBank = randomUUID(), foreignCard = randomUUID(), missing = randomUUID();
    const columns = {
      type: sql`t.type`, isTransferIn: sql`t.is_transfer_in`, householdId: sql`t.household_id`,
      accountId: sql`t.account_id`, transferAccountId: sql`t.transfer_account_id`,
    };

    // Inline inputs model existing report shapes without persisting any rows.
    const { rows } = await db.execute<{ label: string; buckets: string[] }>(sql`
      WITH accounts(id, household_id, is_asset, is_private, is_archived, deleted_at) AS (VALUES
        (${bank}::uuid, ${home}::uuid, true, false, false, NULL::timestamp),
        (${secondBank}::uuid, ${home}::uuid, true, false, false, NULL::timestamp),
        (${card}::uuid, ${home}::uuid, false, true, true, '2026-10-10'::timestamp),
        (${foreignBank}::uuid, ${other}::uuid, true, false, false, NULL::timestamp),
        (${foreignCard}::uuid, ${other}::uuid, false, false, false, NULL::timestamp)
      ),
      legs(label, account_id, transfer_account_id, type, is_transfer_in) AS (VALUES
        ('plainOut', ${bank}::uuid, ${secondBank}::uuid, 'transfer', false),
        ('plainIn', ${bank}::uuid, ${secondBank}::uuid, 'transfer', true),
        ('repayment', ${card}::uuid, ${bank}::uuid, 'transfer', true),
        ('legacyLocalCounterpart', ${bank}::uuid, ${card}::uuid, 'transfer', false),
        ('foreignLiability', ${bank}::uuid, ${foreignCard}::uuid, 'transfer', false),
        ('foreignAsset', ${card}::uuid, ${foreignBank}::uuid, 'transfer', true),
        ('missingCounterpart', ${bank}::uuid, ${missing}::uuid, 'transfer', true),
        ('legacyPlainOut', ${bank}::uuid, NULL::uuid, 'transfer', false),
        ('legacyRepayment', ${card}::uuid, NULL::uuid, 'transfer', true),
        ('cardExpense', ${card}::uuid, NULL::uuid, 'expense', false),
        ('ordinaryIncome', ${bank}::uuid, NULL::uuid, 'income', false)
      )
      SELECT t.label, array_remove(ARRAY[
        CASE WHEN ${flowIncome(columns, true)} THEN 'income' END,
        CASE WHEN ${flowExpense(columns, true)} THEN 'expense' END,
        CASE WHEN ${flowDebtRepayment(columns)} THEN 'debt' END,
        CASE WHEN ${flowRowFilter(columns, true)} THEN 'with-transfers' END,
        CASE WHEN ${flowRowFilter(columns, false)} THEN 'without-transfers' END
      ], NULL) AS buckets
      FROM (SELECT legs.*, ${home}::uuid AS household_id FROM legs) t
    `);

    expect(Object.fromEntries(rows.map(row => [row.label, row.buckets]))).toEqual({
      plainOut: ["expense", "with-transfers"],
      plainIn: ["income", "with-transfers"],
      repayment: ["debt", "with-transfers", "without-transfers"],
      legacyLocalCounterpart: ["with-transfers"],
      foreignLiability: [],
      foreignAsset: [],
      missingCounterpart: [],
      legacyPlainOut: ["expense", "with-transfers"],
      legacyRepayment: ["debt", "with-transfers", "without-transfers"],
      cardExpense: ["expense", "with-transfers", "without-transfers"],
      ordinaryIncome: ["income", "with-transfers", "without-transfers"],
    });
  });
});
