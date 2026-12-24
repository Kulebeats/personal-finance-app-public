import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { transactions, transactionSplits } from "@shared/schema";
import type { WeeklyRecapHistoryData } from "@shared/weekly-recap";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";

describe("FIN-05 recap history spending denomination", () => {
  let reader: SignedHousehold;

  beforeAll(async () => {
    reader = await createSignedHousehold("fin05-recap-spending", "ZMW");
  }, 30_000);

  afterAll(async () => {
    if (reader) await reader.cleanup();
  });

  it("withholds only the affected week and keeps the active-account history cohort", async () => {
    const active = await insertAccount(reader);
    const retired = await insertAccount(reader, { deletedAt: new Date() });
    const history = () => request(reader.app).get("/api/weekly-recap/history").set(reader.headers);
    vi.useFakeTimers({ now: new Date(), toFake: ["Date"] });
    try {
      const before: WeeklyRecapHistoryData = (await history().expect(200)).body.data;
      expect(before.history.length).toBeGreaterThanOrEqual(3);
      const [affected, funded, retiredOnly] = before.history;
      const expense = { householdId: reader.householdId, ownerUserId: reader.userId, accountId: active,
        name: "Synthetic recap history expense", type: "expense" as const };
      const [fundedPosting] = await db.insert(transactions).values([
        { ...expense, date: funded.weekStart, currency: "ZMW", amount: "12.34" },
        { ...expense, date: affected.weekStart, currency: null, amount: "2.00" },
        { ...expense, date: retiredOnly.weekStart, currency: null, amount: "4.00", accountId: retired },
      ]).returning({ id: transactions.id });

      const after: WeeklyRecapHistoryData = (await history().expect(200)).body.data;
      const rest = before.history.slice(3);
      expect(after.history).toEqual([
        { ...affected, summary: {
          netWorth: affected.summary.netWorth, spending: null, spendingMoney: null,
          spendingUnavailableReason: "FINANCIAL_DATA_UNAVAILABLE",
        } },
        { ...funded, summary: {
          netWorth: funded.summary.netWorth, spending: 12.34, spendingMoney: { amount: "12.34", currency: "ZMW" },
        } },
        retiredOnly,
        ...rest,
      ]);

      await db.insert(transactionSplits).values({ transactionId: fundedPosting.id, amount: "4.00" });
      const partial: WeeklyRecapHistoryData = (await history().expect(200)).body.data;
      expect(partial.history).toEqual([
        after.history[0],
        { ...funded, summary: {
          netWorth: funded.summary.netWorth, spending: null, spendingMoney: null,
          spendingUnavailableReason: "FINANCIAL_DATA_UNAVAILABLE",
        } },
        retiredOnly,
        ...rest,
      ]);

      await db.insert(transactionSplits).values({ transactionId: fundedPosting.id, amount: "8.34" });
      const repaired: WeeklyRecapHistoryData = (await history().expect(200)).body.data;
      expect(repaired).toEqual(after);
    } finally {
      vi.useRealTimers();
    }
  });
});
