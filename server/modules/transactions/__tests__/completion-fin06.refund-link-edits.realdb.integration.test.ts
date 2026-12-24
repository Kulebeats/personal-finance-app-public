/**
 * FIN-06 / R10.1: what happens to a link when one of its rows is edited or
 * deleted. An edit that would break the link is refused until it is unlinked.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts, transactions } from "@shared/schema";
import { db } from "../../../db";
import { transactionRepository } from "../../../repositories/TransactionRepository";
import { a, actors, ids, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { clean, dining, privateAccount, seed } from "../../budgets/__tests__/completion-fin06.linked-refund.fixture";
import {
  edit, linkRefund, posted, readRefunds, remove, storedLinks, unlinkRefund, zmw,
} from "./completion-fin06.refund-link.fixture";

type Pair = { original: string; refund: string };
async function linkedPair(isPrivate = false): Promise<Pair> {
  const original = await posted("expense", "100.00", { isPrivate }), refund = await posted("income", "40.00", { isPrivate });
  await linkRefund(refund, original).expect(200);
  return { original, refund };
}
const read = async (id: string) => (await db.select().from(transactions).where(eq(transactions.id, id)))[0];
const sharedBalance = async () => (await db.select({ balance: accounts.balance }).from(accounts)
  .where(eq(accounts.id, ids.sharedAccount)))[0].balance;

describe("FIN-06 editing and deleting linked rows", () => {
  beforeAll(start, 30_000);
  beforeEach(seed);
  afterAll(async () => { await clean(); await stop(); });

  it.each<[string, keyof Pair, object]>([
    ["a smaller refund amount", "refund", { amount: zmw("39.99") }],
    ["a larger refund amount", "refund", { amount: zmw("40.01") }],
    ["a refund that becomes an expense", "refund", { type: "expense" }],
    ["an original that becomes income", "original", { type: "income" }],
    ["an original below its refunds", "original", { amount: zmw("39.99") }],
    ["a refund made private", "refund", { isPrivate: true }],
    ["an original made private", "original", { isPrivate: true }],
  ])("refuses %s until the refund is unlinked", async (_name, side, change) => {
    const pair = await linkedPair();
    const before = await read(pair[side]), balance = await sharedBalance();
    expect((await edit(pair[side], change).expect(409)).body.error.code).toBe("REFUND_LINKED");
    expect(await read(pair[side])).toEqual(before);
    expect(await sharedBalance()).toBe(balance);
    expect(await storedLinks()).toEqual({ [pair.refund]: pair.original });

    await unlinkRefund(pair.refund, pair.original).expect(200);
    await edit(pair[side], change).expect(200);
  });

  it("refuses to publish one side of a private pair", async () => {
    const { original } = await linkedPair(true);
    await edit(original, { isPrivate: false }).expect(409);
  });

  it("refuses an account move that would give the two rows different audiences", async () => {
    const pair = await linkedPair(), hidden = await privateAccount("member");
    // The update API has no account field, so this drives the writer that every account move uses.
    const actor = { householdId: a, userId: actors.get("member")!.id };
    await expect(transactionRepository.update(pair.refund, a, { accountId: hidden }, undefined, undefined, { actor }))
      .rejects.toMatchObject({ code: "REFUND_LINKED" });
    expect((await read(pair.refund)).accountId).toBe(ids.sharedAccount);
  });

  it("allows the edits that keep the link valid, and the link survives them", async () => {
    const { original, refund } = await linkedPair();
    await edit(original, { amount: zmw("40.00") }).expect(200);
    await edit(original, { amount: zmw("150.00") }).expect(200);
    await edit(original, { date: "2026-10-01", categoryId: dining, notes: "Synthetic note" }).expect(200);
    await edit(original, { splits: [{ amount: zmw("100.00"), categoryId: dining }, { amount: zmw("50.00") }] }).expect(200);
    await edit(refund, { date: "2026-08-30", name: "Synthetic renamed refund" }).expect(200);
    // The edit form sends every field, changed or not.
    await edit(refund, { amount: zmw("40.00"), type: "income", isPrivate: false, ownerUserId: actors.get("member")!.id }).expect(200);
    expect(await storedLinks()).toEqual({ [refund]: original });
  });

  it("keeps a live refund usable after its original is deleted", async () => {
    const { original, refund } = await linkedPair();
    await remove(original).expect(200);
    expect((await readRefunds(refund).expect(200)).body.data).toEqual({ original: null, refunds: [] });
    await edit(refund, { amount: zmw("35.00") }).expect(200);
    const replacement = await posted("expense", "80.00");
    await linkRefund(refund, replacement).expect(200);
    expect(await storedLinks()).toEqual({ [refund]: replacement });
  });

  it("leaves no link behind when a refund of a deleted expense becomes an expense", async () => {
    const { original, refund } = await linkedPair();
    await remove(original).expect(200);
    await edit(refund, { type: "expense" }).expect(200);
    expect(await storedLinks()).toEqual({});
  });

  it("frees the original's limit when a refund is deleted", async () => {
    const { original, refund } = await linkedPair();
    await remove(refund).expect(200);
    expect((await readRefunds(original).expect(200)).body.data.refunds).toEqual([]);
    await linkRefund(await posted("income", "90.00"), original).expect(200);
    await edit(original, { amount: zmw("90.00") }).expect(200);
  });
});
