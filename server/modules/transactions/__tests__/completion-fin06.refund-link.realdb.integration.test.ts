/**
 * FIN-06 / R10.1: linking a refund to its original expense through the API.
 * The rules hold under the row locks, and every change is audited with it.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { grzBondPayments, grzBonds, grzTBills } from "@shared/schema";
import { db } from "../../../db";
import { businessAuditService } from "../../../services/BusinessAuditService";
import { calendarClock } from "../../../services/householdCalendarToday";
import { a, actors, app, ids, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { acceptanceRows, categoryBudget, clean, row, seed } from "../../budgets/__tests__/completion-fin06.linked-refund.fixture";
import {
  edit, linkAudits, linkRefund, posted, readRefunds, storedLinks, unlinkRefund, whileRowIsHeld, zmw,
} from "./completion-fin06.refund-link.fixture";

const expense = (amount = "100", state = {}) => row({ amount, date: "2026-09-10", type: "expense", ...state });
const income = (amount = "25", state = {}) => row({ amount, date: "2026-10-12", type: "income", ...state });

async function categorySpent(month: number) {
  const { body } = await request(app).get(`/api/budgets/progress?year=2026&month=${month}`)
    .set("Cookie", actors.get("member")!.cookie).expect(200);
  return (body.data as Array<{ id: string; spent: { amount: string } }>).find(item => item.id === categoryBudget)?.spent.amount;
}

describe("FIN-06 linking a refund", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await seed();
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-11-15T12:00:00Z"));
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await clean(); await stop(); });

  it("moves the refund into the original month when linked, and back to income when unlinked", async () => {
    const { original, refund } = await acceptanceRows();
    expect([await categorySpent(9), await categorySpent(10)]).toEqual(["200.00", "60.00"]);

    const linked = await linkRefund(refund, original).expect(200);
    expect(linked.body.data).toEqual({ refunds: [], original: {
      id: original, name: "Synthetic FIN-06 expense", date: "2026-09-10", amount: { amount: "100.00", currency: "USD" } } });
    expect([await categorySpent(9), await categorySpent(10)]).toEqual(["150.00", "60.00"]);
    expect((await readRefunds(original).expect(200)).body.data).toEqual({ original: null, refunds: [{
      id: refund, name: "Synthetic FIN-06 income", date: "2026-10-12", amount: { amount: "25.00", currency: "USD" } }] });

    const unlinked = await unlinkRefund(refund, original).expect(200);
    expect(unlinked.body.data).toEqual({ original: null, refunds: [] });
    expect([await categorySpent(9), await categorySpent(10)]).toEqual(["200.00", "60.00"]);
    expect(await storedLinks()).toEqual({});
  });

  it("audits one link and one unlink, and nothing for a repeat of either", async () => {
    const original = await expense(), refund = await income();
    for (let attempt = 0; attempt < 2; attempt += 1) await linkRefund(refund, original).expect(200);
    for (let attempt = 0; attempt < 2; attempt += 1) await unlinkRefund(refund, original).expect(200);
    const entry = { householdId: a, userId: actors.get("member")!.id,
      details: { originalTransactionId: original, amount: "25.00", currency: "ZMW" } };
    expect(await linkAudits(refund)).toEqual([{ action: "LINK", ...entry }, { action: "UNLINK", ...entry }]);
  });

  it("stores nothing when the audit row cannot be written, and keeps the link when the unlink audit fails", async () => {
    const original = await expense(), refund = await income();
    const failOnce = () => vi.spyOn(businessAuditService, "log").mockRejectedValueOnce(new Error("Synthetic audit failure"));
    failOnce();
    await linkRefund(refund, original).expect(500);
    expect(await storedLinks()).toEqual({});
    await linkRefund(refund, original).expect(200);
    failOnce();
    await unlinkRefund(refund, original).expect(500);
    expect(await storedLinks()).toEqual({ [refund]: original });
  });

  it("refuses a second original until the first is unlinked", async () => {
    const first = await expense(), second = await expense(), refund = await income();
    await linkRefund(refund, first).expect(200);
    expect((await linkRefund(refund, second).expect(409)).body.error.code).toBe("REFUND_LINKED");
    expect(await storedLinks()).toEqual({ [refund]: first });
    await unlinkRefund(refund, first).expect(200);
    await linkRefund(refund, second).expect(200);
    expect(await storedLinks()).toEqual({ [refund]: second });
  });

  it("keeps a newer link when an old screen unlinks the original it still shows", async () => {
    const first = await expense(), second = await expense(), refund = await income();
    await linkRefund(refund, first).expect(200);
    await unlinkRefund(refund, first).expect(200);
    await linkRefund(refund, second).expect(200);
    const audits = await linkAudits(refund);
    expect((await unlinkRefund(refund, first).expect(200)).body.data.original.id).toBe(second);
    expect(await storedLinks()).toEqual({ [refund]: second });
    expect(await linkAudits(refund)).toEqual(audits);
  });

  it("judges an unlink by the link that exists once it holds the rows", async () => {
    const first = await expense(), second = await expense(), refund = await income();
    await linkRefund(refund, first).expect(200);
    const [response] = await whileRowIsHeld(refund, [() => unlinkRefund(refund, first)], holder => holder.query(
      "UPDATE transaction_refund_links SET original_transaction_id = $2 WHERE refund_transaction_id = $1", [refund, second]));
    expect(response.status).toBe(200);
    expect(await storedLinks()).toEqual({ [refund]: second });
  });

  it("accepts refunds up to the exact amount of the original, and not one ngwee more", async () => {
    const original = await expense("100.00");
    await linkRefund(await income("60.00"), original).expect(200);
    const over = await linkRefund(await income("40.01"), original).expect(409);
    expect(over.body.error).toMatchObject({ code: "REFUND_EXCEEDS_ORIGINAL" });
    await linkRefund(await income("40.00"), original).expect(200);
    expect(Object.keys(await storedLinks())).toHaveLength(2);
  });

  it.each([
    ["the refund is an expense", () => expense("25"), () => expense()],
    ["the original is income", () => income(), () => income("100")],
    ["the refund is pending", () => income("25", { pending: true }), () => expense()],
    ["the refund is pending by status", () => income("25", { status: "pending" }), () => expense()],
    ["the original is pending", () => income(), () => expense("100", { pending: true })],
    ["the currencies differ", () => income("25", { currency: "USD" }), () => expense()],
  ])("refuses the link when %s", async (_name, makeRefund, makeOriginal) => {
    const refund = await makeRefund();
    expect((await linkRefund(refund, await makeOriginal()).expect(400)).body.error.code).toBe("VALIDATION_ERROR");
    expect(await storedLinks()).toEqual({});
  });

  it("refuses a row linked to itself and a malformed id", async () => {
    const refund = await income();
    await linkRefund(refund, refund).expect(400);
    await linkRefund(refund, "not-an-id").expect(400);
    await linkRefund("not-an-id", refund).expect(400);
    await unlinkRefund("not-an-id", refund).expect(400);
    await unlinkRefund(refund, "not-an-id").expect(400);
    await readRefunds("not-an-id").expect(400);
  });

  it("refuses GRZ coupon and T-bill interest as a refund", async () => {
    const original = await expense(), bond = randomUUID(), coupon = randomUUID(), bill = randomUUID();
    const held = { householdId: a, accountId: ids.sharedAccount, faceValue: "1000", purchasePrice: "950", purchaseDate: "2025-01-01" };
    try {
      await db.insert(grzBonds).values({ ...held, id: bond, bondName: "Synthetic FIN-06 bond", tenorYears: 5, maturityDate: "2030-01-01", couponRate: "0.20" });
      await db.insert(grzBondPayments).values({ id: coupon, bondId: bond, paymentDate: "2026-02-12", paymentType: "coupon", grossAmount: "20", netAmount: "20" });
      const paid = await request(app).post(`/api/grz/payments/${coupon}/pay`).set("Cookie", actors.get("owner")!.cookie)
        .set("X-Capital-Subject", actors.get("owner")!.id).set("X-Capital-Household", a)
        .send({ accountId: ids.sharedAccount, date: "2026-02-12" }).expect(200);
      const interest = await income("20");
      await db.insert(grzTBills).values({ ...held, id: bill, tbillName: "Synthetic FIN-06 bill", tenorDays: 91, maturityDate: "2025-04-02", maturityIncomeTxId: interest });
      for (const cash of [paid.body.data.incomeTransactionId as string, interest]) await linkRefund(cash, original).expect(400);
      expect(await storedLinks()).toEqual({});
    } finally {
      await db.delete(grzTBills).where(eq(grzTBills.id, bill));
      await db.delete(grzBondPayments).where(eq(grzBondPayments.bondId, bond));
      await db.delete(grzBonds).where(eq(grzBonds.id, bond));
    }
  });

  it("lets a read-only member see a link but not change it", async () => {
    const original = await expense(), refund = await income();
    await linkRefund(refund, original, "view_only").expect(403);
    await linkRefund(refund, original).expect(200);
    await unlinkRefund(refund, original, "view_only").expect(403);
    expect((await readRefunds(refund, "view_only").expect(200)).body.data.original.id).toBe(original);
    expect(await storedLinks()).toEqual({ [refund]: original });
  });

  it("never lets two concurrent links exceed the original", async () => {
    const original = await expense("100"), refunds = [await income("60"), await income("60")];
    const responses = await whileRowIsHeld(original, refunds.map(refund => () => linkRefund(refund, original)));
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    expect(Object.keys(await storedLinks())).toHaveLength(1);
  });

  it("never lets a link and a smaller original amount both succeed", async () => {
    const original = await posted("expense", "100.00"), refund = await posted("income", "60.00");
    const responses = await whileRowIsHeld(original, [
      () => linkRefund(refund, original), () => edit(original, { amount: zmw("50.00") }),
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  });
});
