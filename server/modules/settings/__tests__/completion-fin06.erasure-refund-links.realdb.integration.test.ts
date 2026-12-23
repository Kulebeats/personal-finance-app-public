/**
 * FIN-06 / R10.1: who a surviving refund link is attributed to after the member
 * who made it is erased. A shared household keeps the user row as a tombstone,
 * so the ON DELETE SET NULL on linked_by never runs; erasure must clear it.
 */
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transactionRefundLinks, users } from "@shared/schema";
import { db } from "../../../db";
import { a, actors, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { clean, seed } from "../../budgets/__tests__/completion-fin06.linked-refund.fixture";
import { linkRefund, posted } from "../../transactions/__tests__/completion-fin06.refund-link.fixture";
import { eraseAccount } from "../settings.account-deletion.service";

describe("FIN-06 erasing the member who linked a refund", () => {
  beforeAll(start, 30_000);
  beforeEach(seed);
  afterAll(async () => { await clean(); await stop(); });

  it("keeps the shared link and forgets who made it, leaving a co-member's link attributed", async () => {
    const member = actors.get("member")!.id, owner = actors.get("owner")!.id;
    const pair = async (role: "member" | "owner") => {
      const original = await posted("expense", "100.00", { role }), refund = await posted("income", "25.00", { role });
      await linkRefund(refund, original, role).expect(200);
      return refund;
    };
    const mine = await pair("member"), theirs = await pair("owner");
    const attribution = async () => new Map((await db.select().from(transactionRefundLinks)
      .where(inArray(transactionRefundLinks.refundTransactionId, [mine, theirs]))).map(link => [link.refundTransactionId, link.linkedBy]));
    expect(await attribution()).toEqual(new Map([[mine, member], [theirs, owner]]));

    const [account] = await db.select({ email: users.email }).from(users).where(eq(users.id, member));
    await eraseAccount({ userId: member, householdId: a, userEmail: account.email });

    const [tombstone] = await db.select({ erasedAt: users.erasedAt }).from(users).where(eq(users.id, member));
    expect(tombstone.erasedAt).not.toBeNull();
    expect(await attribution()).toEqual(new Map([[mine, null], [theirs, owner]]));
  });
});
