import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Request, Response } from "express";
import { beforeEach, expect, it, vi } from "vitest";
import type { NetWorthData } from "@shared/weekly-recap";
import { householdMembers, households, userDisplaySettings, userNotificationPreferences, users } from "@shared/schema";
import { analyticsService } from "../../../services/AnalyticsService";
import { apiErrorMiddleware } from "../../../utils/errorHandler";
import { weeklyRecapController } from "../weekly-recap.controller";

const storage = vi.hoisted(() => ({
  select: vi.fn(),
  execute: vi.fn(),
  transaction: vi.fn(),
  readWorth: vi.fn(),
}));
vi.mock("../../../db", () => ({
  db: { select: storage.select, execute: storage.execute, transaction: storage.transaction },
  pool: {},
}));
vi.mock("../../../config/redis", () => ({ redis: null, productionRedis: null }));
vi.mock("../../../services/RecurringService", () => ({ recurringService: {} }));
vi.mock("../recap-worth.reader", () => ({
  readRecipientWorth: storage.readWorth,
  readRecipientWorthBatch: vi.fn(),
}));
vi.mock("../../../utils/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), requestError: vi.fn() },
  safeRouteTemplate: () => "/api/weekly-recap",
}));

const householdId = "00000000-0000-4000-8000-000000000001";
const userId = "00000000-0000-4000-8000-000000000002";
const weekStart = "2026-11-16";
const weekEnd = "2026-11-22";
const capturedWorth = {
  status: "partial",
  currency: "GBP",
  current: 900,
  currentMoney: { amount: "900.00", currency: "GBP" },
  asOf: weekEnd,
  previous: null,
  change: null,
  changePercent: null,
  trend: null,
  series: [],
} satisfies NetWorthData;

function selectedRows(rows: readonly object[]) {
  return {
    where() { return this; },
    for() { return this; },
    orderBy() { return this; },
    limit() { return this; },
    then(resolve: (value: readonly object[]) => unknown) {
      return Promise.resolve(rows).then(resolve);
    },
  };
}

type SpendingPeriod = { from: string; to: string; amount: string };
const dialect = new PgDialect();

function readExecutor(tables: Map<unknown, readonly object[]>, spending: readonly SpendingPeriod[]) {
  const from = vi.fn((table: unknown) => {
    const rows = tables.get(table);
    if (!rows) throw new Error("Unexpected table read in the recap currency fixture");
    return selectedRows(rows);
  });
  const breakdowns: unknown[][] = [];
  const execute = vi.fn(async (statement: SQL) => {
    const { params, sql } = dialect.sqlToQuery(statement);
    if (/\bSELECT EXISTS\s*\(/i.test(sql)) return { rows: [{ missing: false }] };
    // Report rows have been priced successfully in these synthetic periods.
    if (/\bFROM\s+distinct_needs\b/i.test(sql)) return { rows: [] };
    if (!/\bAS\s+grand_total\b/i.test(sql)) {
      if (/\bread_report_export_visibility_revision\s*\(/i.test(sql)) return { rows: [{ revision: "0" }] };
      throw new Error("Unexpected SQL in the recap currency fixture");
    }

    breakdowns.push(params);
    const period = spending.find(period => params.includes(period.from) && params.includes(period.to));
    return { rows: period ? [{
      entity_id: "00000000-0000-4000-8000-000000000003",
      label: "Groceries",
      value: period.amount,
      grand_total: period.amount,
      color: null,
    }] : [] };
  });
  return { from, execute, breakdowns, select: () => ({ from }) };
}

function seedHousehold(
  ambientCurrency: string | null,
  spending: readonly SpendingPeriod[] = [],
  snapshotCurrency = ambientCurrency,
) {
  const tables = new Map<unknown, readonly object[]>([
    [households, [{ id: householdId, currency: ambientCurrency }]],
    [householdMembers, [{ householdId, userId, role: "owner" }]],
    [users, [{ id: userId }]],
    [userDisplaySettings, [{
      userId,
      currency: "EUR",
      dashboardWidgets: { weeklyRecap: { includeRecurring: false } },
    }]],
    [userNotificationPreferences, [{ userId, inAppEnabled: true, emailEnabled: false }]],
  ]);
  const ambient = readExecutor(tables, spending);
  const snapshotTables = new Map(tables);
  snapshotTables.set(households, [{ id: householdId, currency: snapshotCurrency }]);
  const transactions: Array<{ options: unknown; executor: ReturnType<typeof readExecutor> }> = [];
  storage.select.mockImplementation(ambient.select);
  storage.execute.mockImplementation(ambient.execute);
  storage.transaction.mockImplementation(async (run: (tx: object) => Promise<unknown>, options?: unknown) => {
    const executor = readExecutor(snapshotTables, spending);
    transactions.push({ options, executor });
    return run(executor);
  });
  storage.readWorth.mockResolvedValue(capturedWorth);
  return { ambient, transactions, executors: () => [ambient, ...transactions.map(({ executor }) => executor)] };
}

async function recapResponse() {
  const request = {
    method: "GET",
    path: "/api/weekly-recap",
    query: { weekStart, weekEnd },
    householdContext: { householdId, userId, role: "owner" },
    session: { userId },
  } as unknown as Request;
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const expressResponse = response as unknown as Response;
  await weeklyRecapController.getRecap(request, expressResponse, (error?: unknown) => {
    if (!(error instanceof Error)) throw error;
    apiErrorMiddleware(error, request, expressResponse, vi.fn());
  });

  expect(response.json).toHaveBeenCalledTimes(1);
  return { status: response.status.mock.calls[0][0], body: response.json.mock.calls[0][0] };
}

beforeEach(() => { vi.resetAllMocks(); });

it("refuses to publish recap spending without a saved household currency", async () => {
  const { executors } = seedHousehold(null);

  const response = await recapResponse();

  const selectedTables = executors().flatMap(executor => executor.from.mock.calls.map(([table]) => table));
  expect(selectedTables).toContain(householdMembers);
  expect(selectedTables).toContain(households);
  expect(response).toMatchObject({
    status: 422,
    body: { success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } },
  });
});

it("publishes genuine zero in a household's explicitly saved USD", async () => {
  const { executors } = seedHousehold("USD");

  const response = await recapResponse();

  const selectedTables = executors().flatMap(executor => executor.from.mock.calls.map(([table]) => table));
  expect(selectedTables).toContain(userDisplaySettings);
  expect(executors().flatMap(executor => executor.breakdowns)).toHaveLength(2);
  expect(response).toMatchObject({
    status: 200,
    body: {
      success: true,
      data: {
        weekStart,
        weekEnd,
        netWorth: { currency: "GBP", currentMoney: { amount: "900.00", currency: "GBP" } },
        spending: { total: 0, totalMoney: { amount: "0.00", currency: "USD" }, hasData: false, topCategories: [] },
      },
    },
  });
});

it("reads both ZAR periods and their saved denomination in one reporting snapshot", async () => {
  const previousStart = "2026-11-09";
  const previousEnd = "2026-11-15";
  const { ambient, transactions } = seedHousehold("USD", [
    { from: weekStart, to: weekEnd, amount: "202.01" },
    { from: previousStart, to: previousEnd, amount: "200.00" },
  ], "ZAR");

  const response = await recapResponse();

  expect.soft(response, "spending in the snapshot currency").toMatchObject({
    status: 200,
    body: {
      success: true,
      data: {
        weekStart,
        weekEnd,
        netWorth: { currency: "GBP" },
        spending: {
          total: 202.01,
          totalMoney: { amount: "202.01", currency: "ZAR" },
          changePercent: 1.01,
          topCategories: [{ name: "Groceries", amountMoney: { amount: "202.01", currency: "ZAR" } }],
        },
      },
    },
  });

  expect.soft(ambient.execute.mock.calls.length, "ambient spending reads").toBe(0);
  const reporting = transactions.filter(({ executor }) => executor.breakdowns.length > 0);
  expect(reporting, "transactions used for spending reads").toHaveLength(1);
  const [{ options, executor }] = reporting;
  expect(options).toMatchObject({ isolationLevel: "repeatable read", accessMode: "read only" });
  expect(executor.from).toHaveBeenCalledWith(households);
  expect(executor.breakdowns).toEqual(expect.arrayContaining([
    expect.arrayContaining([weekStart, weekEnd, "ZAR"]),
    expect.arrayContaining([previousStart, previousEnd, "ZAR"]),
  ]));
});

it("preserves ordinary spending reports' fallback with no saved household currency", async () => {
  const { transactions } = seedHousehold(null);

  const report = await analyticsService.getSpendingBreakdown(householdId, userId, {
    from: weekStart, to: weekEnd, groupBy: "category",
  });

  expect(storage.execute).not.toHaveBeenCalled();
  expect(transactions).toHaveLength(1);
  const [{ options, executor }] = transactions;
  expect(options).toMatchObject({ isolationLevel: "repeatable read", accessMode: "read only" });
  expect(executor.from.mock.calls.map(([table]) => table)).toEqual([householdMembers, households]);
  expect(executor.execute).toHaveBeenCalledTimes(3);
  expect(report).toMatchObject({
    range: { from: weekStart, to: weekEnd, baseCurrency: "USD" },
    total: { amount: "0.00", currency: "USD" },
    items: [],
  });
});
