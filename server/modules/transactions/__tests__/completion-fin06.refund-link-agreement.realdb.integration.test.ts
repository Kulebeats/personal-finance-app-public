/**
 * FIN-06 / R10.1: Budget progress and Budget Comparison give one answer for a
 * linked expense while its rows are retyped or edited towards an over-refund.
 */
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { transactions } from "@shared/schema";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { actors, app, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";
import { categoryBudget, clean, groceries, link, row, seed } from "../../budgets/__tests__/completion-fin06.linked-refund.fixture";
import {
  edit, hideAccount, linkRefund, posted, secondAccount, storedLinks, unlinkRefund, zmw,
} from "./completion-fin06.refund-link.fixture";

const read = (path: string) => request(app).get(path).set("Cookie", actors.get("owner")!.cookie);
const progress = () => read("/api/budgets/progress?year=2026&month=9");
const comparison = () => read("/api/reports/cashflow/budget?from=2026-09-01&to=2026-09-30&interval=month&scope=household");

/** The owner's groceries spend for September, from both readers. */
async function spend() {
  const budgets = (await progress().expect(200)).body.data as Array<{ id: string; spent: { amount: string } }>;
  const report = (await comparison().expect(200)).body.data.comparison as Array<{ categoryId: string; actual: { amount: string } }>;
  return { progress: budgets.find(item => item.id === categoryBudget)?.spent.amount,
    comparison: report.find(item => item.categoryId === groceries)?.actual.amount };
}
const both = (amount: string) => ({ progress: amount, comparison: amount });

const grocery = (type: "expense" | "income", amount: string, role: Role = "member", accountId?: string) =>
  posted(type, amount, { role, accountId, categoryId: groceries });

type Pair = { original: string; refund: string };
/** An expense of 100.00 refunded 40.00, beside another expense of 10.00. */
async function linkedPair(): Promise<Pair> {
  await grocery("expense", "10.00");
  const original = await grocery("expense", "100.00"), refund = await grocery("income", "40.00");
  await linkRefund(refund, original).expect(200);
  return { original, refund };
}

describe("FIN-06 budget readers agree on edited refunds", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await seed();
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-11-15T12:00:00Z"));
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await clean(); await stop(); });

  it.each<[string, keyof Pair, object, string]>([
    ["the refund becomes an expense", "refund", { type: "expense" }, "150.00"],
    ["the expense becomes income", "original", { type: "income" }, "10.00"],
    ["the expense drops below the refund", "original", { amount: zmw("39.99") }, "49.99"],
    ["the refund grows past the expense", "refund", { amount: zmw("100.01") }, "110.00"],
  ])("when %s: unchanged while refused, then the same new figure", async (_name, side, change, after) => {
    const pair = await linkedPair();
    expect(await spend()).toEqual(both("70.00"));
    await edit(pair[side], change).expect(409);
    expect(await spend()).toEqual(both("70.00"));

    await unlinkRefund(pair.refund, pair.original).expect(200);
    await edit(pair[side], change).expect(200);
    expect(await spend()).toEqual(both(after));
  });

  it("when an edit drops a link the member could not see", async () => {
    await grocery("expense", "10.00");
    const refundAccount = await secondAccount(), expenseAccount = await secondAccount();
    const cut = { original: await grocery("expense", "100.00"), refund: await grocery("income", "60.00", "owner", refundAccount) };
    const retyped = { original: await grocery("expense", "70.00", "owner", expenseAccount), refund: await grocery("income", "25.00") };
    for (const pair of [cut, retyped]) await linkRefund(pair.refund, pair.original, "owner").expect(200);
    await hideAccount(refundAccount);
    await hideAccount(expenseAccount);
    expect(await spend()).toEqual(both("95.00"));

    await edit(cut.original, { amount: zmw("50.00") }).expect(200);
    expect(await spend()).toEqual(both("105.00"));
    await edit(retyped.refund, { type: "expense" }).expect(200);
    expect(await spend()).toEqual(both("155.00"));
    expect(await storedLinks()).toEqual({});
  });

  // No writer leaves these states behind; the readers must still agree if one is ever stored.
  async function storedPair(): Promise<Pair> {
    await row({ amount: "10", date: "2026-09-10", type: "expense" });
    const pair = { original: await row({ amount: "100", date: "2026-09-10", type: "expense" }),
      refund: await row({ amount: "40", date: "2026-09-12", type: "income" }) };
    await link(pair.refund, pair.original);
    expect(await spend()).toEqual(both("70.00"));
    return pair;
  }

  it("when a stored link points from a row that is an expense", async () => {
    const { refund } = await storedPair();
    await db.update(transactions).set({ type: "expense" }).where(eq(transactions.id, refund));
    expect(await spend()).toEqual(both("150.00"));
  });

  it("when a stored refund exceeds its expense: neither gives a figure", async () => {
    const { original } = await storedPair();
    await db.update(transactions).set({ amount: "39.99" }).where(eq(transactions.id, original));
    for (const response of [await progress(), await comparison()]) {
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe("FINANCIAL_DATA_UNAVAILABLE");
    }
  });
});
