/** NEW-05 operator review against the current protected PostgreSQL schema. */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient, QueryResultRow } from "pg";
import { it } from "vitest";
import { pool } from "../../../db";
import { getPostgresError } from "../../../utils/postgresError";

const sqlSha256 = "3B0884ECDF25D65F8E7C33274569EDE63F1FB7B158FB41CBCF24CE2E071A1965";
const absent = "RECEIPT_ABSENT";
const conflict = "CURRENT_TYPE_CLASS_CONFLICT";
const invalidCurrency = "STORED_CURRENCY_MISSING_OR_INVALID";
const differentCurrency = "STORED_CURRENCY_MISMATCH";
const differentClass = "RECEIPT_CLASS_DIFFERS_FROM_CURRENT";
const sentinel = "Synthetic NEW-05 review detail";

type Receipt = { mode: "posted" | "history_only"; isAsset: boolean; delta: string };
type AccountSeed = { type?: "credit" | "checking"; isAsset?: boolean; currency?: string; balance?: string };
type TransactionSeed = { currency?: string | null; receipt?: Receipt; deleted?: boolean; source?: "manual" | "csv_import" };
type ReviewCase = {
  account?: AccountSeed;
  transaction?: TransactionSeed;
  copies?: 2;
  reasons: string[];
};
type Observation = { account_id: string; transaction_id: string; reasons: string[] };

const posted: Receipt = { mode: "posted", isAsset: false, delta: "18.43" };
const assetReceipt: Receipt = { ...posted, isAsset: true, delta: "-18.43" };
const primaryCases: ReviewCase[] = [
  // The two transactions under one liability witness the secondary transaction-ID order.
  { copies: 2, reasons: [absent] },
  { account: { balance: "-127.34" }, reasons: [absent] },
  { account: { isAsset: true }, transaction: { receipt: assetReceipt }, reasons: [conflict] },
  { account: { type: "checking" }, transaction: { receipt: posted }, reasons: [conflict] },
  { transaction: { currency: "USD", receipt: posted }, reasons: [differentCurrency] },
  { account: { currency: "Z1W" }, transaction: { receipt: posted }, reasons: [invalidCurrency] },
  { transaction: { currency: null }, reasons: [absent, invalidCurrency] },
  { transaction: { currency: "Z1W" }, reasons: [absent, invalidCurrency] },
  { transaction: { receipt: assetReceipt }, reasons: [differentClass] },
  { account: { isAsset: true }, reasons: [absent, conflict] },
  { transaction: { currency: "USD", receipt: assetReceipt }, reasons: [differentCurrency, differentClass] },
  { transaction: { receipt: posted }, reasons: [] },
  { account: { balance: "-127.34" }, transaction: { receipt: posted }, reasons: [] },
  { transaction: { receipt: { ...posted, mode: "history_only", delta: "0.00" }, source: "csv_import" }, reasons: [] },
  { account: { type: "checking", isAsset: true }, reasons: [] },
  { transaction: { deleted: true }, reasons: [absent] },
];

function reviewFixture(householdId: string, cases: ReviewCase[]) {
  // Seed in reverse ID order so expected order comes from the SQL, not the fixture insertion order.
  const accountIds = cases.map(() => randomUUID()).sort().reverse();
  return cases.map((entry, index) => ({ ...entry, householdId, accountId: accountIds[index],
    transactionIds: Array.from({ length: entry.copies ?? 1 }, () => randomUUID()).sort().reverse(),
  }));
}
type Fixture = ReturnType<typeof reviewFixture>;

function expectedRows(fixture: Fixture): Observation[] {
  const expected = fixture.flatMap(({ accountId, transactionIds, reasons }) => reasons.length
    ? transactionIds.map(transactionId => ({ account_id: accountId, transaction_id: transactionId, reasons })) : []);
  return expected.sort((left, right) => {
    const l = `${left.account_id}:${left.transaction_id}`, r = `${right.account_id}:${right.transaction_id}`;
    return l < r ? -1 : l > r ? 1 : 0;
  });
}

// Report labels and approved fixture IDs without attaching actual rows or a PostgreSQL error detail.
function checkEqual(actual: unknown, expected: unknown, label: string, scope: string) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`${label} [${scope}]: FAIL`);
}

async function query<Row extends QueryResultRow = QueryResultRow>(
  client: PoolClient, label: string, scope: string, text: string, values: unknown[] = [],
) {
  try {
    return await client.query<Row>(text, values);
  } catch {
    throw new Error(`${label} [${scope}]: FAIL`);
  }
}

const insertTransaction = `INSERT INTO public.transactions
  (id, household_id, account_id, date, name, original_name, notes, amount, currency, type, source,
   posting_mode, posted_account_is_asset, posted_balance_delta, deleted_at)
  VALUES ($1, $2, $3, '2026-01-12', $4, $5, $6, '18.43', $7, 'expense', $8, $9, $10, $11, $12)`;

function transactionValues(id: string, householdId: string, accountId: string, entry: TransactionSeed = {}) {
  const { currency = "ZMW", receipt, deleted = false, source = "manual" } = entry;
  return [id, householdId, accountId, `${sentinel} title`, `${sentinel} counterparty`, `${sentinel} notes 192.0.2.61`,
    currency, source, receipt?.mode ?? null, receipt?.isAsset ?? null, receipt?.delta ?? null,
    deleted ? "2026-01-13T00:00:00Z" : null];
}

async function seed(client: PoolClient, fixture: Fixture) {
  for (const { householdId, accountId, account, transactionIds, transaction } of fixture) {
    const { type = "credit", isAsset = false, currency = "ZMW", balance = "127.34" } = account ?? {};
    await query(client, "insert synthetic account", householdId, `INSERT INTO public.accounts
      (id, household_id, name, type, is_asset, currency, balance, initial_balance)
      VALUES ($1, $2, $3, $4, $5, $6, $7, '83.79')`, [accountId, householdId, `${sentinel} account`, type, isAsset, currency, balance]);
    for (const id of transactionIds) {
      await query(client, "insert synthetic transaction", householdId,
        insertTransaction, transactionValues(id, householdId, accountId, transaction));
    }
  }
}

async function verifyIncompleteReceiptRefused(client: PoolClient, householdId: string, accountId: string) {
  await query(client, "begin constraint check", householdId, "BEGIN");
  try {
    const incomplete = transactionValues(randomUUID(), householdId, accountId);
    incomplete[8] = "posted";
    const refusal = await client.query(insertTransaction, incomplete).then(() => undefined, getPostgresError);
    checkEqual({ code: refusal?.code, constraint: refusal?.constraint },
      { code: "23514", constraint: "chk_transaction_posting_receipt" }, "incomplete receipt constraint", householdId);
  } finally {
    await query(client, "rollback constraint check", householdId, "ROLLBACK");
  }
}

async function snapshot(client: PoolClient, householdIds: string[], entityIds: string[]) {
  const scope = householdIds.join(",");
  const read = async (table: string, predicate: string, values: unknown[]) => {
    const result = await query<{ snapshot_text: string }>(client, `snapshot ${table}`, scope,
      `SELECT to_jsonb(t)::text AS snapshot_text FROM public.${table} t WHERE ${predicate} ORDER BY t.id`, values);
    return result.rows.map(({ snapshot_text }) => snapshot_text);
  };
  // Read textual whole rows to avoid changing numeric precision or timestamp representations in JavaScript.
  const households = "t.household_id = ANY($1::uuid[])";
  return {
    accounts: await read("accounts", households, [householdIds]),
    transactions: await read("transactions", households, [householdIds]),
    audit: await read("audit_logs", `${households} OR t.entity_id = ANY($2::uuid[])`, [householdIds, entityIds]),
    outbox: await read("outbox_events", `${households} OR t.aggregate_id = ANY($2::uuid[])`, [householdIds, entityIds]),
  };
}

it("runs the pinned liability review against scoped synthetic observations without changing stored rows", async () => {
  const sql = (await readFile(new URL("./new05.legacy-liability-review.sql", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  checkEqual(createHash("sha256").update(sql, "utf8").digest("hex").toUpperCase(), sqlSha256, "operator SQL digest", "pinned artifact");

  const householdIds = [randomUUID(), randomUUID()];
  const [primaryId, secondaryId] = householdIds;
  const unusedId = randomUUID();
  const scope = householdIds.join(",");
  const primary = reviewFixture(primaryId, primaryCases);
  const secondary = reviewFixture(secondaryId, [{ reasons: [absent] }]);
  const cases = [...primary, ...secondary];
  const wrongHouseholdLinkId = randomUUID();
  const entityIds = [...householdIds, wrongHouseholdLinkId, ...cases.flatMap(entry => [entry.accountId, ...entry.transactionIds])];
  const client = await pool.connect().catch(() => { throw new Error(`connect protected database [${scope}]: FAIL`); });
  let fixturesInserted = false;

  try {
    await query(client, "insert synthetic households", scope, `INSERT INTO public.households (id, name, currency)
      VALUES ($1, $3, 'ZMW'), ($2, $3, 'ZMW')`, [primaryId, secondaryId, `${sentinel} household`]);
    fixturesInserted = true;
    await seed(client, cases);
    // The ordinary account FK accepts this synthetic A-to-B link. The review must exclude it for both binds.
    await query(client, "insert cross-household observation control", primaryId, insertTransaction,
      transactionValues(wrongHouseholdLinkId, primaryId, secondary[0].accountId));
    await verifyIncompleteReceiptRefused(client, primaryId, primary[0].accountId);

    const committedBefore = await snapshot(client, householdIds, entityIds);
    await query(client, "begin read-only review", scope, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const mode = await query(client, "read review transaction settings", scope,
        `SELECT current_setting('transaction_read_only') AS read_only, current_setting('transaction_isolation') AS isolation`);
      checkEqual(mode.rows, [{ read_only: "on", isolation: "repeatable read" }], "review transaction mode", scope);
      const before = await snapshot(client, householdIds, entityIds);
      checkEqual(before, committedBefore, "read-only view matches committed baseline", scope);
      checkEqual(before.accounts.length, cases.length, "account fixture count", scope);
      checkEqual(before.transactions.length, cases.reduce((count, entry) => count + entry.transactionIds.length, 1),
        "transaction fixture count", scope);

      const bindings = [
        { householdId: primaryId, expected: expectedRows(primary) },
        { householdId: secondaryId, expected: expectedRows(secondary) },
        { householdId: unusedId, expected: [] },
      ];
      for (const { householdId, expected } of bindings) {
        for (const check of ["review", "repeat review"]) {
          const result = await query<Observation>(client, check, householdId, sql, [householdId]);
          checkEqual(result.fields.map(({ name }) => name), ["account_id", "transaction_id", "reasons"], `${check} columns`, householdId);
          checkEqual(result.rows, expected, `${check} ordered observations`, householdId);
          checkEqual(await snapshot(client, householdIds, entityIds), before, `${check} whole-row preservation`, scope);
        }
      }

      const different = { ...before, transactions: [...before.transactions.slice(1), `${sentinel} mismatch`] };
      let comparisonFailure: unknown;
      try { checkEqual(different, before, "synthetic preservation mismatch", scope); }
      catch (error) { comparisonFailure = error; }
      checkEqual(comparisonFailure instanceof Error ? comparisonFailure.message : undefined,
        `synthetic preservation mismatch [${scope}]: FAIL`, "comparison failure output", scope);
    } finally {
      await query(client, "end read-only review", scope, "ROLLBACK");
      // A fresh read can see committed effects hidden by the review's repeatable-read view.
      const committedAfter = await snapshot(client, householdIds, entityIds);
      checkEqual(committedAfter, committedBefore, "committed whole-row preservation", scope);
    }
  } finally {
    try {
      if (fixturesInserted) {
        await query(client, "delete synthetic households", scope,
          "DELETE FROM public.households WHERE id = ANY($1::uuid[])", [householdIds]);
      }
    } finally {
      client.release(true);
    }
  }
});
