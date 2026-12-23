import type { Request, Response } from "express";
import { afterEach, expect, it, vi } from "vitest";
import type { NetWorthData } from "@shared/weekly-recap";
import { CalculationError } from "../../../core/calculations/errors";
import { weeklyRecapController } from "../weekly-recap.controller";

const reads = vi.hoisted(() => ({
  findMember: vi.fn(),
  readCalendar: vi.fn(),
  readWorthBatch: vi.fn(),
  readSpending: vi.fn(),
}));
vi.mock("../../../db", () => {
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ currency: "ZAR" }] }) }) }),
  };
  return { db: { transaction: <T>(read: (executor: typeof tx) => Promise<T>) => read(tx) }, pool: {} };
});
vi.mock("../../../repositories/HouseholdRepository", () => ({
  householdRepository: { findMember: reads.findMember },
}));
vi.mock("../../../services/AnalyticsService", () => ({ analyticsService: { getSpendingBreakdown: reads.readSpending } }));
vi.mock("../../../services/RecurringService", () => ({ recurringService: {} }));
vi.mock("../recap-week", async (importOriginal) => ({
  ...await importOriginal<typeof import("../recap-week")>(),
  readRecapCalendar: reads.readCalendar,
}));
vi.mock("../recap-worth.reader", () => ({
  readRecipientWorth: vi.fn(),
  readRecipientWorthBatch: reads.readWorthBatch,
}));

const householdId = "history-household";
const userId = "history-recipient";
const weeks = [
  { from: "2026-10-25", to: "2026-10-31" },
  { from: "2026-10-18", to: "2026-10-24" },
  { from: "2026-10-11", to: "2026-10-17" },
  { from: "2026-10-04", to: "2026-10-10" },
  { from: "2026-09-27", to: "2026-10-03" },
  { from: "2026-09-20", to: "2026-09-26" },
  { from: "2026-09-13", to: "2026-09-19" },
  { from: "2026-09-06", to: "2026-09-12" },
];

const exactSpending = { amount: "92500000000000.04", currency: "ZAR" };
const zeroSpending = { amount: "0.00", currency: "ZAR" };

const initialWorth: NetWorthData = {
  status: "unavailable",
  current: null,
  previous: null,
  change: null,
  changePercent: null,
  trend: null,
  series: [],
};

afterEach(() => { vi.restoreAllMocks(); });

it("publishes each week's exact, zero or unavailable spending after recipient revalidation", async () => {
  reads.readCalendar.mockResolvedValue({ today: "2026-10-29", firstDay: 0 });
  reads.findMember.mockResolvedValue({ role: "owner" });
  const revalidatedWorth = weeks.map<NetWorthData>(({ to }, index) => ({
    ...initialWorth,
    status: "partial",
    currency: "GBP",
    asOf: to,
    current: 900 + index,
    currentMoney: { amount: `${900 + index}.00`, currency: "GBP" },
  }));
  reads.readWorthBatch.mockResolvedValue(revalidatedWorth);
  reads.readSpending
    .mockResolvedValue({ total: zeroSpending, items: [] })
    .mockResolvedValueOnce({ total: exactSpending, items: [] })
    .mockResolvedValueOnce({ total: zeroSpending, items: [] })
    .mockRejectedValueOnce(new CalculationError("MISSING_FX_RATE"));

  const req = {
    householdContext: { householdId, userId, role: "owner" },
    session: { userId },
    query: {},
  } as unknown as Request;
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn((body: unknown) => JSON.stringify(body)) };
  const next = vi.fn();
  await weeklyRecapController.getHistory(req, res as unknown as Response, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledTimes(1);
  expect(reads.readCalendar).toHaveBeenCalledExactlyOnceWith(householdId, userId);
  expect(reads.readSpending.mock.calls).toEqual(weeks.map(({ from, to }) => [
    householdId, userId, { from, to, groupBy: "category" }, expect.objectContaining({ currency: "ZAR" }),
  ]));
  expect(reads.findMember).toHaveBeenLastCalledWith(householdId, userId);
  expect(reads.readWorthBatch).toHaveBeenCalledExactlyOnceWith(householdId, userId, weeks);
  const lastRecipientCheck = reads.findMember.mock.invocationCallOrder.at(-1)!;
  expect(lastRecipientCheck).toBeGreaterThan(reads.readSpending.mock.invocationCallOrder.at(-1)!);
  expect(lastRecipientCheck).toBeLessThan(reads.readWorthBatch.mock.invocationCallOrder[0]);

  const body = JSON.parse(res.json.mock.results[0].value) as {
    success: boolean;
    data: {
      history: Array<{
        weekStart: string;
        weekEnd: string;
        summary: { netWorth: NetWorthData; spending: number | null };
      }>;
    };
  };
  const { history } = body.data;
  expect(body.success).toBe(true);
  expect(history.map(({ weekStart, weekEnd }) => ({ from: weekStart, to: weekEnd }))).toEqual(weeks);
  expect(history.map(({ summary }) => summary.netWorth)).toEqual(revalidatedWorth);
  expect(history[0].summary).toMatchObject({ spending: 92_500_000_000_000.05, spendingMoney: exactSpending });
  expect(history[1].summary).toMatchObject({ spending: 0, spendingMoney: zeroSpending });
  expect(history[2].summary).toMatchObject({ spending: null, spendingMoney: null, spendingUnavailableReason: "MISSING_FX_RATE" });
  expect(history[3].summary).toMatchObject({ spending: 0, spendingMoney: zeroSpending });
});
