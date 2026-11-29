import { describe, expect, it } from "vitest";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { accounts, householdMembers, transactions } from "@shared/schema";
import { isAppLockStatement } from "../app-lock-wait";

/** pg_stat_activity keeps track_activity_query_size − 1 bytes of a statement (1024 by default). */
const SHOWN_BYTES = 1023;
const qb = new QueryBuilder();

function asShown(query: string): string {
  return Buffer.from(query).subarray(0, SHOWN_BYTES).toString();
}

/** Visibility-style subqueries that name other tables after the main one. */
function visibleAccounts(householdId: string) {
  return qb.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.householdId, householdId), eq(accounts.isPrivate, false)));
}
function activeMembers(householdId: string) {
  return qb.select({ id: householdMembers.userId }).from(householdMembers)
    .where(eq(householdMembers.householdId, householdId));
}

describe("isAppLockStatement", () => {
  it("matches a Drizzle locking select on its main table, not on a subquery's table", () => {
    const query = qb.select().from(transactions)
      .where(and(eq(transactions.id, "t"), inArray(transactions.accountId, visibleAccounts("h"))))
      .for("update").toSQL().sql;
    expect(isAppLockStatement(query, "transactions")).toBe(true);
    expect(isAppLockStatement(query, "accounts")).toBe(false);
  });

  it("matches a locking select cut at 1024 bytes, past its lock clause", () => {
    const query = qb.select().from(transactions)
      .where(and(
        eq(transactions.id, "t"), eq(transactions.householdId, "h"), isNull(transactions.deletedAt),
        inArray(transactions.accountId, visibleAccounts("h")),
        inArray(transactions.ownerUserId, activeMembers("h")),
      ))
      .for("share").toSQL().sql;
    const shown = asShown(query);
    expect(Buffer.byteLength(query)).toBeGreaterThan(SHOWN_BYTES);
    expect(shown).not.toMatch(/for share$/);
    expect(isAppLockStatement(shown, "transactions")).toBe(true);
    expect(isAppLockStatement(shown, "accounts")).toBe(false);
  });

  it("rejects a short plain select, a cut delete, and a holder's raw SQL", () => {
    expect(isAppLockStatement(qb.select().from(accounts).where(eq(accounts.id, "a")).toSQL().sql, "accounts")).toBe(false);
    const longDelete = `delete from "transactions" where "id" in (${Array.from({ length: 200 }, (_, i) => `$${i + 1}`).join(", ")})`;
    expect(isAppLockStatement(asShown(longDelete), "transactions")).toBe(false);
    expect(isAppLockStatement("SELECT id FROM transactions WHERE id=$1 FOR UPDATE", "transactions")).toBe(false);
  });
});
