import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { accounts, households, transactions, userNotificationPreferences, users } from "@shared/schema";
import { db } from "../../../db";
import { sendEmail } from "../../../services/emailService";
import { sendWeeklyRecapEmail } from "../weekly-recap.email.service";
import { a, actors, app, b, ids, reset, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

/**
 * OPS-006 (recap part): the in-app weekly recap must fail visibly when a rate
 * is missing, as the emailed digest already does, never show a spending total
 * of 0. The digest already labels spending with the household currency (the
 * OPS-006 "$" premise was stale), and this pins that it stays so.
 * Signed HTTP routes, the spending reads and the digest rendering are real;
 * only the SMTP transport is a stub.
 */
vi.mock("../../../services/emailService", () => ({ sendEmail: vi.fn() }));
const smtp = vi.mocked(sendEmail);

function day(offset: number) {
  const value = new Date();
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}
const from = day(-3), to = day(3), spentOn = day(-1);
// No test seeds a rate for this currency, so the conversion has nothing to use.
const UNRATED_CURRENCY = "ISK";
const unratedAccount = randomUUID(), unratedTx = randomUUID(), zmwTx = randomUUID();

function signedRecap() {
  return request(app).get(`/api/weekly-recap?weekStart=${from}&weekEnd=${to}`).set("Cookie", actors.get("owner")!.cookie);
}

describe("weekly recap fails visibly instead of reporting zero spending", () => {
  beforeAll(async () => {
    await start();
    await db.insert(userNotificationPreferences).values({ userId: actors.get("owner")!.id, notificationType: "weekly_recap", emailEnabled: true });
  }, 20_000);
  beforeEach(async () => {
    await reset();
    smtp.mockReset();
    smtp.mockResolvedValue(true);
    await db.update(households).set({ aiConsentGiven: true }).where(inArray(households.id, [a, b]));
  });
  afterAll(async () => {
    await db.delete(transactions).where(inArray(transactions.id, [unratedTx, zmwTx]));
    await stop();
  });

  it("answers the in-app recap with 422 MISSING_FX_RATE when a week's spending has no rate", async () => {
    const owner = actors.get("owner")!.id;
    await db.insert(accounts).values({ id: unratedAccount, householdId: a, name: "OPS unrated", type: "checking",
      currency: UNRATED_CURRENCY, initialBalance: "500.00", balance: "500.00", isPrivate: false, ownerUserId: owner });
    await db.insert(transactions).values({ id: unratedTx, householdId: a, accountId: unratedAccount, ownerUserId: owner,
      date: spentOn, name: "OPS unrated purchase", amount: "40.00", currency: UNRATED_CURRENCY, type: "expense", isPrivate: false });

    const response = await signedRecap();

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ success: false, error: { code: "MISSING_FX_RATE" } });
  });

  it("labels the digest's spending with the household currency, never $", async () => {
    const owner = actors.get("owner")!.id;
    await db.insert(transactions).values({ id: zmwTx, householdId: a, accountId: ids.sharedAccount, ownerUserId: owner,
      date: spentOn, name: "OPS kwacha purchase", amount: "1234.50", currency: "ZMW", type: "expense", isPrivate: false });
    const [recipient] = await db.select({ email: users.email }).from(users).where(eq(users.id, owner));

    expect(await sendWeeklyRecapEmail(owner, a, recipient.email, from, to)).toBe("sent");

    const html = smtp.mock.calls[0][0].html;
    // Intl separates the code and amount with a no-break space (U+00A0).
    expect(html).toMatch(/ZMW\s1,234\.50/);
    expect(html).not.toMatch(/\$\s?1,234\.50/);
  });

  it("refuses live and historical spending without a saved reporting currency", async () => {
    // Start with empty spending across history and its comparison weeks.
    await resetAccountsAndMembership();
    const owner = actors.get("owner")!;
    const signed = (path: string) => request(app).get(`/api/weekly-recap${path}`).set("Cookie", owner.cookie);
    const usdAccount = randomUUID();
    const usdExpense = randomUUID();
    async function readCurrency() {
      const [row] = await db.select({ currency: households.currency }).from(households).where(eq(households.id, a));
      return row.currency;
    }
    const originalCurrency = await readCurrency();

    try {
      await db.update(households).set({ currency: null }).where(eq(households.id, a));
      expect(await readCurrency()).toBeNull();

      const liveMissing = await signed("");
      const historyMissing = await signed("/history");
      for (const [view, response] of [["live", liveMissing], ["history", historyMissing]] as const) {
        expect.soft(response.status, `${view} missing reporting currency status`).toBe(422);
        expect.soft(response.body, `${view} missing reporting currency error`).toMatchObject({
          success: false,
          error: { code: "FINANCIAL_DATA_UNAVAILABLE" },
        });
        expect.soft(response.body, `${view} withheld spending`).not.toHaveProperty("data");
      }

      await db.update(households).set({ currency: "USD" }).where(eq(households.id, a));
      expect(await readCurrency()).toBe("USD");

      const liveZero = await signed("").expect(200);
      const week = { weekStart: liveZero.body.data.weekStart as string, weekEnd: liveZero.body.data.weekEnd as string };
      const historyZero = await signed("/history").expect(200);
      expect(liveZero.body.data.spending).toMatchObject({
        total: 0, totalMoney: { amount: "0.00", currency: "USD" }, hasData: false,
      });
      expect(historyZero.body.data.history).toEqual(expect.arrayContaining([
        expect.objectContaining({
          ...week,
          summary: expect.objectContaining({ spending: 0, spendingMoney: { amount: "0.00", currency: "USD" } }),
        }),
      ]));

      await db.insert(accounts).values({
        id: usdAccount, householdId: a, ownerUserId: owner.id, name: "OPS native USD", type: "checking",
        currency: "USD", initialBalance: "100.00", balance: "87.66", isPrivate: false,
      });
      await db.insert(transactions).values({
        id: usdExpense, householdId: a, accountId: usdAccount, ownerUserId: owner.id,
        date: week.weekStart, currency: "USD", name: "OPS native USD purchase", amount: "12.34",
        type: "expense", isPrivate: false,
      });

      const liveFunded = await signed("").query(week).expect(200);
      const historyFunded = await signed("/history").expect(200);
      expect(liveFunded.body.data).toMatchObject({
        ...week,
        spending: { total: 12.34, totalMoney: { amount: "12.34", currency: "USD" }, hasData: true },
      });
      expect(historyFunded.body.data.history).toEqual(expect.arrayContaining([
        expect.objectContaining({
          ...week,
          summary: expect.objectContaining({ spending: 12.34, spendingMoney: { amount: "12.34", currency: "USD" } }),
        }),
      ]));
      expect(smtp).not.toHaveBeenCalled();
    } finally {
      await db.transaction(async tx => {
        await tx.delete(transactions).where(eq(transactions.id, usdExpense));
        await tx.delete(accounts).where(eq(accounts.id, usdAccount));
        await tx.update(households).set({ currency: originalCurrency }).where(eq(households.id, a));
      });
      expect(await readCurrency()).toBe(originalCurrency);
    }
  });
});
