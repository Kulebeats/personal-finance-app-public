import type { Request, Response } from "express";
import { beforeEach, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { NetWorthData } from "@shared/weekly-recap";
import { CalculationError } from "../../../core/calculations/errors";
import { weeklyRecapController } from "../weekly-recap.controller";

const reads = vi.hoisted(() => ({
  findMember: vi.fn(),
  readCalendar: vi.fn(),
  projectWorth: vi.fn(),
  readSpending: vi.fn(),
  readRevision: vi.fn(),
  lockRecipient: vi.fn(),
}));
vi.mock("../../../db", () => {
  const tx = {
    select: () => ({ from: () => ({ where: () => ({
      limit: async () => [{ currency: "ZAR" }],
      for: reads.lockRecipient,
    }) }) }),
    execute: reads.readRevision,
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
  projectRecipientWorth: reads.projectWorth,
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

beforeEach(() => {
  vi.resetAllMocks();
  reads.readCalendar.mockResolvedValue({ today: "2026-10-29", firstDay: 0 });
  reads.findMember.mockResolvedValue({ role: "owner" });
  reads.lockRecipient.mockResolvedValue([{ role: "owner" }]);
  reads.readRevision.mockResolvedValue({ rows: [{ revision: "4" }] });
});

const request = {
  householdContext: { householdId, userId, role: "owner" },
  session: { userId },
  query: {},
} as unknown as Request;

it("publishes each week's exact, zero or unavailable spending after recipient revalidation", async () => {
  const revalidatedWorth = weeks.map<NetWorthData>(({ to }, index) => ({
    ...initialWorth,
    status: "partial",
    currency: "GBP",
    asOf: to,
    current: 900 + index,
    currentMoney: { amount: `${900 + index}.00`, currency: "GBP" },
  }));
  reads.projectWorth.mockResolvedValue(revalidatedWorth);
  reads.readSpending
    .mockResolvedValue({ total: zeroSpending, items: [] })
    .mockResolvedValueOnce({ total: exactSpending, items: [] })
    .mockResolvedValueOnce({ total: zeroSpending, items: [] })
    .mockRejectedValueOnce(new CalculationError("MISSING_FX_RATE"));

  const res = { status: vi.fn().mockReturnThis(), json: vi.fn((body: unknown) => JSON.stringify(body)) };
  const next = vi.fn();
  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledTimes(1);
  expect(reads.readCalendar).toHaveBeenCalledExactlyOnceWith(householdId, userId);
  expect(reads.readSpending.mock.calls).toEqual(weeks.map(({ from, to }) => [
    householdId, userId, { from, to, groupBy: "category" },
    expect.objectContaining({ currency: "ZAR", activeAccountsOnly: true }),
  ]));
  expect(reads.findMember).toHaveBeenCalledWith(householdId, userId);
  const snapshot = reads.readSpending.mock.calls[0][3];
  expect(reads.projectWorth).toHaveBeenCalledExactlyOnceWith(snapshot.tx, householdId, userId, weeks);
  const dialect = new PgDialect();
  expect(reads.readRevision.mock.calls.map(([statement]) => dialect.sqlToQuery(statement).params))
    .toEqual([[householdId, false], [householdId, true]]);
  expect(reads.lockRecipient).toHaveBeenCalledExactlyOnceWith("share");
  const publicationGrant = reads.lockRecipient.mock.invocationCallOrder[0];
  expect(publicationGrant).toBeGreaterThan(reads.projectWorth.mock.invocationCallOrder[0]);
  expect(publicationGrant).toBeLessThan(reads.readRevision.mock.invocationCallOrder[1]);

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

it("withholds the complete history when both attempts cross a visibility change", async () => {
  for (const revision of ["4", "5", "5", "6"]) {
    reads.readRevision.mockResolvedValueOnce({ rows: [{ revision }] });
  }
  reads.readSpending.mockResolvedValue({ total: zeroSpending, items: [] });
  reads.projectWorth.mockResolvedValue(weeks.map(() => initialWorth));
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();

  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(reads.projectWorth).toHaveBeenCalledTimes(2);
  expect(reads.lockRecipient).toHaveBeenCalledTimes(2);
  expect(next).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ statusCode: 409, code: "CONFLICT" }));
  expect(res.json).not.toHaveBeenCalled();
});
