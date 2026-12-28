import type { Request, Response } from "express";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { NetWorthData, WeeklyRecapHistoryData } from "@shared/weekly-recap";
import { CalculationError } from "../../../core/calculations/errors";
import { weeklyRecapController } from "../weekly-recap.controller";

const reads = vi.hoisted(() => ({
  readCaptured: vi.fn(),
  readCalendar: vi.fn(),
  projectWorth: vi.fn(),
  readSpending: vi.fn(),
  readRevision: vi.fn(),
  lockRecipient: vi.fn(),
}));
vi.mock("../../../db", () => {
  const where = () => Object.assign(Promise.resolve([{ role: "owner" }]), {
    limit: async () => [{ currency: "ZAR", timeZone: "UTC" }],
    for: reads.lockRecipient,
  });
  const tx = {
    select: () => ({ from: () => ({ where, innerJoin: () => ({ where }) }) }),
    execute: reads.readRevision,
  };
  return { db: { transaction: <T>(read: (executor: typeof tx) => Promise<T>) => read(tx) }, pool: {} };
});
vi.mock("../recap-period-capture.reader", async original => ({
  ...await original<typeof import("../recap-period-capture.reader")>(),
  readCapturedRecapHistory: reads.readCaptured,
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
  vi.useFakeTimers({ now: new Date("2026-10-29T12:00:00Z"), toFake: ["Date"] });
  reads.readCaptured.mockResolvedValue([]);
  reads.lockRecipient.mockResolvedValue([{ role: "owner" }]);
  reads.readRevision.mockResolvedValue({ rows: [{ revision: "4" }] });
});

afterEach(() => { vi.useRealTimers(); });

const request = {
  householdContext: { householdId, userId, role: "owner" },
  session: { userId },
  query: {},
} as unknown as Request;

it("publishes the live preview and saved weeks only after recipient revalidation", async () => {
  const previewWorth = { ...initialWorth, status: "partial", asOf: "2026-10-29",
    current: 900, currentMoney: { amount: "900.00", currency: "GBP" } };
  const captured = {
    weekStart: weeks[1].from, weekEnd: weeks[1].to,
    summary: { netWorth: initialWorth, spending: 0, spendingMoney: zeroSpending },
  };
  reads.projectWorth.mockResolvedValue([previewWorth]);
  reads.readCaptured.mockResolvedValue([captured]);
  reads.readSpending.mockResolvedValue({ total: exactSpending, items: [] });
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();

  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledOnce();
  expect(reads.readCalendar).toHaveBeenCalledExactlyOnceWith(householdId, userId);
  expect(reads.readSpending).toHaveBeenCalledExactlyOnceWith(
    householdId, userId, { ...weeks[0], groupBy: "category" },
    expect.objectContaining({ currency: "ZAR", activeAccountsOnly: true }),
  );
  const snapshot = reads.readSpending.mock.calls[0][3];
  expect(reads.projectWorth).toHaveBeenCalledExactlyOnceWith(snapshot.tx, householdId, userId, [weeks[0]]);
  expect(reads.readCaptured).toHaveBeenCalledExactlyOnceWith(
    snapshot.tx, { householdId, userId, role: "owner" }, weeks.at(-1)?.from, "2026-10-29",
  );
  const dialect = new PgDialect();
  expect(reads.readRevision.mock.calls.map(([statement]) => dialect.sqlToQuery(statement).params))
    .toEqual([[householdId, false], [householdId, true]]);
  expect(reads.lockRecipient).toHaveBeenCalledExactlyOnceWith("share");
  const publicationGrant = reads.lockRecipient.mock.invocationCallOrder[0];
  expect(publicationGrant).toBeGreaterThan(reads.projectWorth.mock.invocationCallOrder[0]);
  expect(publicationGrant).toBeLessThan(reads.readRevision.mock.invocationCallOrder[1]);

  const body: { success: boolean; data: WeeklyRecapHistoryData } = res.json.mock.calls[0][0];
  const { history } = body.data;
  expect(body.success).toBe(true);
  expect(history.map(({ weekStart, weekEnd }) => ({ from: weekStart, to: weekEnd }))).toEqual(weeks);
  expect(history[0].summary).toMatchObject({
    netWorth: previewWorth, spending: 92_500_000_000_000.05, spendingMoney: exactSpending,
  });
  expect(history[1]).toEqual(captured);
  expect(history[2].summary).toMatchObject({
    netWorth: { status: "unavailable" }, spending: null, spendingMoney: null,
    spendingUnavailableReason: "FINANCIAL_DATA_UNAVAILABLE",
  });
});

it("keeps the original household week and capture cutoff across midnight and a visibility retry", async () => {
  vi.setSystemTime(new Date("2026-10-31T23:59:59Z"));
  reads.readCalendar.mockImplementationOnce(async () => {
    // The calendar sampled Saturday; the service starts its data read after Sunday begins.
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    return { today: "2026-10-31", firstDay: 0 };
  });
  for (const revision of ["4", "5", "5", "5"]) {
    reads.readRevision.mockResolvedValueOnce({ rows: [{ revision }] });
  }
  reads.readSpending.mockResolvedValue({ total: { amount: "17.23", currency: "ZAR" }, items: [] });
  const previewWorth = { ...initialWorth, status: "partial", asOf: "2026-10-31",
    current: 90, currentMoney: { amount: "90.00", currency: "GBP" } };
  reads.projectWorth.mockResolvedValue([previewWorth]);
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();

  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(next).not.toHaveBeenCalled();
  expect(reads.readCalendar).toHaveBeenCalledExactlyOnceWith(householdId, userId);
  expect(reads.readCaptured.mock.calls.map(([, , earliest, cutoff]) => [earliest, cutoff])).toEqual([
    ["2026-09-06", "2026-10-31"], ["2026-09-06", "2026-10-31"],
  ]);
  expect(reads.readSpending.mock.calls.map(([, , window]) => window)).toEqual([
    { ...weeks[0], groupBy: "category" }, { ...weeks[0], groupBy: "category" },
  ]);
  expect(reads.projectWorth.mock.calls.map(([, , , windows]) => windows)).toEqual([[weeks[0]], [weeks[0]]]);
  expect(reads.lockRecipient).toHaveBeenCalledTimes(2);
  expect(res.status).toHaveBeenCalledExactlyOnceWith(200);
  expect(res.json).toHaveBeenCalledOnce();
  expect(res.json.mock.calls[0][0].data.history[0]).toMatchObject({
    weekStart: weeks[0].from, weekEnd: weeks[0].to,
    summary: { netWorth: previewWorth, spending: 17.23, spendingMoney: { amount: "17.23", currency: "ZAR" } },
  });
});

it("fits overlapping saved ranges into seven completed slots without replacing the live preview", async () => {
  vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  reads.readCalendar.mockResolvedValue({ today: "2026-11-02", firstDay: 0 });
  reads.readSpending.mockResolvedValue({ total: { amount: "42.00", currency: "ZAR" }, items: [] });
  reads.projectWorth.mockResolvedValue([initialWorth]);

  const saved = (weekStart: string, weekEnd: string, spending: number): WeeklyRecapHistoryData["history"][number] => ({
    weekStart, weekEnd, summary: {
      netWorth: initialWorth, spending, spendingMoney: { amount: spending.toFixed(2), currency: "ZAR" },
    },
  });
  const overlapsPreview = saved("2026-10-26", "2026-11-01", 21);
  const earlierTie = saved("2026-10-17", "2026-10-23", 22);
  const laterTie = saved("2026-10-19", "2026-10-25", 23);
  const exact = saved("2026-10-11", "2026-10-17", 24);
  const overlapsExact = saved("2026-10-12", "2026-10-18", 25);
  reads.readCaptured.mockResolvedValue([earlierTie, overlapsExact, laterTie, exact, overlapsPreview]);
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();

  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(next).not.toHaveBeenCalled();
  const history: WeeklyRecapHistoryData["history"] = res.json.mock.calls[0][0].data.history;
  expect(history).toHaveLength(8);
  expect(history[0]).toMatchObject({
    weekStart: "2026-11-01", weekEnd: "2026-11-07", summary: { spending: 42, netWorth: initialWorth },
  });
  expect(history.slice(1, 4)).toEqual([overlapsPreview, laterTie, exact]);
  expect(new Set(history.map(({ weekStart, weekEnd }) => weekStart + "/" + weekEnd)).size).toBe(8);
  expect(history.slice(4).map(item => item.summary.spending)).toEqual([null, null, null, null]);
  expect(reads.readSpending).toHaveBeenCalledExactlyOnceWith(
    householdId, userId, { from: "2026-11-01", to: "2026-11-07", groupBy: "category" }, expect.anything(),
  );
});

it("shows both saved weeks after the week start moves from Friday to Sunday", async () => {
  vi.setSystemTime(new Date("2026-11-06T12:00:00Z"));
  reads.readCalendar.mockResolvedValue({ today: "2026-11-06", firstDay: 0 });
  reads.readSpending.mockResolvedValue({ total: zeroSpending, items: [] });
  reads.projectWorth.mockResolvedValue([initialWorth]);
  const saved = (weekStart: string, weekEnd: string, spending: number): WeeklyRecapHistoryData["history"][number] => ({
    weekStart, weekEnd, summary: {
      netWorth: initialWorth, spending, spendingMoney: { amount: spending.toFixed(2), currency: "ZAR" },
    },
  });
  // The older week shares more dates with October 25-31, the only completed week the newer one can fill.
  const older = saved("2026-10-23", "2026-10-29", 31);
  const newer = saved("2026-10-30", "2026-11-05", 32);
  reads.readCaptured.mockResolvedValue([older, newer]);
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();

  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(next).not.toHaveBeenCalled();
  const history: WeeklyRecapHistoryData["history"] = res.json.mock.calls[0][0].data.history;
  expect(history).toHaveLength(8);
  expect(history.slice(1, 3)).toEqual([newer, older]);
  expect(history.slice(3).map(item => item.summary.spending)).toEqual([null, null, null, null, null]);
});

it("retains the typed missing-rate failure for the live preview", async () => {
  reads.readSpending.mockRejectedValue(new CalculationError("MISSING_FX_RATE"));
  reads.projectWorth.mockResolvedValue([initialWorth]);
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();

  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].data.history[0].summary).toMatchObject({
    spending: null, spendingMoney: null, spendingUnavailableReason: "MISSING_FX_RATE",
  });
});

it("withholds the complete history when both attempts cross a visibility change", async () => {
  for (const revision of ["4", "5", "5", "6"]) {
    reads.readRevision.mockResolvedValueOnce({ rows: [{ revision }] });
  }
  reads.readSpending.mockResolvedValue({ total: zeroSpending, items: [] });
  reads.projectWorth.mockResolvedValue([initialWorth]);
  const res = { status: vi.fn(), json: vi.fn() };
  const next = vi.fn();

  await weeklyRecapController.getHistory(request, res as unknown as Response, next);

  expect(reads.readCaptured).toHaveBeenCalledTimes(2);
  expect(reads.projectWorth).toHaveBeenCalledTimes(2);
  expect(reads.lockRecipient).toHaveBeenCalledTimes(2);
  expect(next).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ statusCode: 409, code: "CONFLICT" }));
  expect(res.json).not.toHaveBeenCalled();
});
