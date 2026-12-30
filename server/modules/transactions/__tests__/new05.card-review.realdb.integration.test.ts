import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { eq, inArray, or, sql } from "drizzle-orm";
import request from "supertest";
import { it } from "vitest";
import { accounts, auditLogs, outboxEvents, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db, pool } from "../../../db";

const REVIEW_SHA256 = "3B0884ECDF25D65F8E7C33274569EDE63F1FB7B158FB41CBCF24CE2E071A1965";
const REVIEW_COLUMNS = ["account_id", "transaction_id", "reasons"];
const DATE = "2026-02-12";
const cases = [
  { type: "expense", initialBalance: "500.00", amount: "45.50", delta: "45.50", balance: "545.50" },
  { type: "income", initialBalance: "100.00", amount: "130.00", delta: "-130.00", balance: "-30.00" },
] as const;

// Keep rows, SQL failures and response bodies out of assertion diagnostics.
function check(passed: unknown, label: string): asserts passed {
  if (!passed) throw new Error(`NEW-05 ${label}`);
}

async function operation<T>(label: string, run: () => PromiseLike<T>): Promise<T> {
  try {
    return await run();
  } catch {
    throw new Error(`NEW-05 ${label} failed`);
  }
}

function matches(row: unknown, expected: Record<string, unknown>) {
  return typeof row === "object" && row !== null && Object.entries(expected).every(([key, value]) => Reflect.get(row, key) === value);
}

async function postCard(actor: SignedHousehold, terms: (typeof cases)[number]) {
  const accountId = await operation("insert synthetic card", () => insertAccount(actor, {
    name: `Synthetic NEW-05 ${terms.type} card`, type: "credit", isAsset: false,
    initialBalance: terms.initialBalance, balance: terms.initialBalance,
  }));
  const idempotencyKey = randomUUID();
  const response = await operation("signed card posting", () => request(actor.app).post("/api/transactions").set(actor.headers).send({
    accountId, idempotencyKey, date: DATE, name: `Synthetic NEW-05 ${terms.type}`,
    notes: `Synthetic review sentinel ${terms.type}`, type: terms.type, amount: { amount: terms.amount, currency: "ZMW" },
  }));
  const data = response.body?.data;
  const id: unknown = data?.id;
  check(response.status === 201 && response.body?.success === true && response.body.isDuplicate === false &&
    typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) &&
    data.accountId === accountId && data.type === terms.type &&
    matches(data.amount, { amount: terms.amount, currency: "ZMW" }), `confirm signed ${terms.type} response`);
  return { ...terms, accountId, id, idempotencyKey };
}

type CardPosting = Awaited<ReturnType<typeof postCard>>;

async function snapshot({ householdId, userId }: SignedHousehold, postings: CardPosting[]) {
  const accountIds = postings.map(({ accountId }) => accountId);
  const transactionIds = postings.map(({ id }) => id);
  // Preserve database timestamp and numeric precision in the whole-row comparisons.
  return operation("read scoped evidence", async () => ({
    accounts: await db.select({ row: accounts, exact: sql<string>`to_jsonb(${accounts})::text` }).from(accounts)
      .where(or(eq(accounts.householdId, householdId), inArray(accounts.id, accountIds))).orderBy(accounts.id),
    transactions: await db.select({ row: transactions, exact: sql<string>`to_jsonb(${transactions})::text` }).from(transactions)
      .where(or(eq(transactions.householdId, householdId), inArray(transactions.id, transactionIds))).orderBy(transactions.id),
    audits: await db.select({ row: auditLogs, exact: sql<string>`to_jsonb(${auditLogs})::text` }).from(auditLogs)
      .where(or(eq(auditLogs.householdId, householdId), eq(auditLogs.userId, userId), inArray(auditLogs.entityId, transactionIds)))
      .orderBy(auditLogs.id),
    outbox: await db.select({ row: outboxEvents, exact: sql<string>`to_jsonb(${outboxEvents})::text` }).from(outboxEvents)
      .where(or(eq(outboxEvents.householdId, householdId), inArray(outboxEvents.aggregateId, transactionIds))).orderBy(outboxEvents.id),
  }));
}

function checkPosting(state: Awaited<ReturnType<typeof snapshot>>, actor: SignedHousehold, posting: CardPosting) {
  const { householdId, userId } = actor;
  const { accountId, amount, type, id, idempotencyKey, initialBalance, balance, delta } = posting;
  const fields = { accountId, amount, date: DATE, type, currency: "ZMW", source: "manual",
    postingMode: "posted", postedAccountIsAsset: false, postedBalanceDelta: delta, isPrivate: false, ownerUserId: userId };
  const account = state.accounts.find(({ row }) => row.id === accountId)?.row;
  check(matches(account, { householdId, ownerUserId: userId, type: "credit", isAsset: false, currency: "ZMW", initialBalance, balance }),
    `verify native ${type} card balance`);
  const transaction = state.transactions.find(({ row }) => row.id === id)?.row;
  check(matches(transaction, { ...fields, householdId, idempotencyKey, deletedAt: null }), `verify complete ${type} posting receipt`);
  const creates = state.audits.map(({ row }) => row)
    .filter(row => row.entityType === "transaction" && row.entityId === id && row.action === "CREATE");
  check(creates.length === 1 && creates[0].householdId === householdId && creates[0].userId === userId &&
    matches((creates[0].details as { newValue?: unknown } | null)?.newValue, fields), `verify bound ${type} CREATE audit`);
  const events = state.outbox.map(({ row }) => row).filter(row => row.aggregateId === id && row.eventType === "transaction.created");
  check(events.length === 1 && events[0].householdId === householdId && events[0].aggregateType === "transaction" &&
    matches(events[0].payload, { id, accountId, amount, type }), `verify bound ${type} outbox event`);
}

it("excludes modern card debt and true card credit from the pinned legacy liability review", async () => {
  const text = readFileSync(new URL("./new05.legacy-liability-review.sql", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  check(createHash("sha256").update(text).digest("hex").toUpperCase() === REVIEW_SHA256, "verify review SQL pin");

  const actor = await operation("create signed synthetic household", () => createSignedHousehold("new05-card-review", "ZMW"));
  try {
    const postings = [await postCard(actor, cases[0]), await postCard(actor, cases[1])];
    check(postings[0].id !== postings[1].id && postings[0].accountId !== postings[1].accountId, "confirm distinct fixture IDs");
    const before = await snapshot(actor, postings);
    check(before.accounts.length === 2 && before.transactions.length === 2, "confirm both in-scope cards and postings");
    for (const posting of postings) checkPosting(before, actor, posting);

    // A separate connection reads the whole row sets so repeatable read cannot hide a concurrent change.
    const unchanged = async (phase: string) => {
      const after = await snapshot(actor, postings);
      for (const table of ["accounts", "transactions", "audits", "outbox"] as const) {
        check(isDeepStrictEqual(before[table], after[table]), `${phase} preserves ${table}`);
      }
    };

    const reader = await operation("lease review connection", () => pool.connect());
    try {
      await operation("begin read-only review", () => reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"));
      try {
        const mode = await operation("read review transaction mode", () => reader.query(
          "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only",
        ));
        check(matches(mode.rows[0], { isolation: "repeatable read", read_only: "on" }), "verify read-only repeatable snapshot");
        for (const phase of ["first review", "second review"]) {
          const result = await operation(phase, () => reader.query(text, [actor.householdId]));
          check(isDeepStrictEqual(result.fields.map(field => field.name), REVIEW_COLUMNS), `${phase} returns only the approved columns`);
          check(result.rows.length === 0, `${phase} excludes both proven postings`);
          await unchanged(phase);
        }
      } finally {
        await operation("end read-only review", () => reader.query("ROLLBACK"));
      }
    } finally {
      reader.release();
    }
    await unchanged("completed review");
  } finally {
    await operation("clean signed fixture", () => actor.cleanup());
  }
}, 30_000);
