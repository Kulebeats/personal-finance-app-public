import { beforeEach, expect, it, vi } from "vitest";
import { Money } from "../../../core/money";
import { projectCashFlow } from "../ai.cashflow-projection";
import { renderLocalSummary } from "../ai.local-templates";
import { sanitizeCashFlowData } from "../ai.sanitizer";

const { readRules, readQuotes, readZone } = vi.hoisted(() => ({ readRules: vi.fn(), readQuotes: vi.fn(), readZone: vi.fn() }));
vi.mock("../../../db", () => {
  const tx = { select: () => ({ from: () => ({ where: async () => [{ timeZone: readZone() }] }) }) };
  return { db: { ...tx, transaction: (run: (reader: typeof tx) => unknown) => run(tx) } };
});
vi.mock("../../../services/recurring/RecurringAudienceQuery", () => ({ listVisibleRecurringRules: readRules }));
vi.mock("../../../repositories/AccountValuationFx", async importOriginal => ({
  ...await importOriginal<typeof import("../../../repositories/AccountValuationFx")>(),
  readAccountValuationQuotes: readQuotes,
}));

const asOf = new Date("2026-10-14T12:00:00.000Z");
const day = { asOf, ownDate: "2026-10-14", utcDate: "2026-10-14" };
const actor = { householdId: "household", userId: "viewer", role: "member" } as const;
const bill = {
  id: "verified-bill", type: "expense", amount: "100.00", verifiedCurrency: "ZMW",
  frequency: "weekly", isActive: true, isPaused: false, nextDueDate: "2026-11-03",
};
const unprovenBill = { ...bill, id: "unproven-bill", frequency: "monthly", verifiedCurrency: null, amount: "10.00" };
function quote(fromCurrency: string, toCurrency: string, rate: string) {
  return { fromCurrency, toCurrency, rate, provider: "yahoo_finance", effectiveDate: "2026-10-14",
    validThrough: "2026-10-14", quotedAt: new Date("2026-10-14T10:00:00.000Z") };
}
function usdProjection(months = 1) {
  return projectCashFlow({ actor, currency: "USD", months, asOf, balances: [{ accountId: "account", accountName: "Checking",
    accountType: "checking", currency: "USD", balance: new Money("100.00", "USD"), isActive: true }] });
}

// No stored time zone: the household's calendar date is the UTC date.
beforeEach(() => {
  readRules.mockReset(); readQuotes.mockReset(); readQuotes.mockResolvedValue([]);
  readZone.mockReset(); readZone.mockReturnValue(null);
});

it("converts the verified ZMW bill at a trusted dated quote", async () => {
  readRules.mockResolvedValue([bill]);
  readQuotes.mockResolvedValue([quote("ZMW", "USD", "0.04")]);

  const [month] = await usdProjection();
  expect(month.outflow?.currency).toBe("USD");
  expect(month.outflow?.toString()).toBe("17.32");
  expect(month.projectedEndingBalance?.toString()).toBe("82.68");
  expect(readRules).toHaveBeenCalledWith(actor);
  expect(readQuotes).toHaveBeenCalledWith(expect.anything(), ["ZMW"], "USD", day, "household");
});

it("uses the reciprocal of a trusted same-day quote when the market only publishes the other direction", async () => {
  readRules.mockResolvedValue([bill]);
  readQuotes.mockImplementation(async (_tx: unknown, _sources: string[], target: string) =>
    target === "ZMW" ? [quote("USD", "ZMW", "25")] : []);

  const [month] = await usdProjection();
  expect(month.outflow?.toString()).toBe("17.32");
  expect(month.projectedEndingBalance?.toString()).toBe("82.68");
  expect(readQuotes).toHaveBeenCalledWith(expect.anything(), ["USD"], "ZMW", day, "household");
});

it("reports missing verified FX without obscuring zero inflow or restoring an unknown running balance", async () => {
  readRules.mockResolvedValue([{ ...bill, endDate: "2026-11-30" }]);
  const tooLate = { ...quote("ZMW", "USD", "0.04"), quotedAt: new Date("2026-10-14T13:00:00.000Z") };
  readQuotes.mockResolvedValue([tooLate]);

  const points = await usdProjection(2);
  expect(sanitizeCashFlowData(points).projections).toEqual([
    { month: "2026-11", inflow: "0.00", outflow: null, net: null, projectedEndingBalance: null },
    { month: "2026-12", inflow: "0.00", outflow: "0.00", net: "0.00", projectedEndingBalance: null },
  ]);
  const summary = renderLocalSummary([sanitizeCashFlowData(points)], "USD");
  expect(summary).toContain("in USD 0.00, out unavailable, net unavailable, balance unavailable");
});

it("keeps same-currency normalization and skips the FX lookup", async () => {
  readRules.mockResolvedValue([bill]);
  const [month] = await projectCashFlow({ actor, currency: "ZMW", balances: [], months: 1, asOf });
  expect(month.outflow?.toString()).toBe("433.00");
  expect(readQuotes).not.toHaveBeenCalled();
});

it.each(["income", "expense"] as const)("limits unproven %s to relevant months and leaves the opposite side known", async (type) => {
  const known = { ...bill, type: type === "income" ? "expense" : "income", amount: "40.00", frequency: "monthly" };
  readRules.mockResolvedValue([
    known,
    { ...unprovenBill, type, nextDueDate: "2026-12-31", endDate: "2027-01-01" },
    { ...unprovenBill, id: "after-horizon", nextDueDate: "2027-03-01" },
  ]);

  const points = await projectCashFlow({ actor, currency: "ZMW", balances: [], months: 4, asOf });
  const signedNet = type === "income" ? "-40.00" : "40.00";
  const money = (amount: string | null) => ({ inflow: type === "income" ? amount : "40.00",
    outflow: type === "expense" ? amount : "40.00" });
  expect(sanitizeCashFlowData(points).projections).toEqual([
    { month: "2026-11", ...money("0.00"), net: signedNet, projectedEndingBalance: signedNet },
    { month: "2026-12", ...money(null), net: null, projectedEndingBalance: null },
    { month: "2027-01", ...money(null), net: null, projectedEndingBalance: null },
    { month: "2027-02", ...money("0.00"), net: signedNet, projectedEndingBalance: null },
  ]);
  expect(readQuotes).not.toHaveBeenCalled();
});

it.each([
  ["Africa/Lusaka", "2026-12-31T22:30:00.000Z", "2027-01-01", ["2027-02", "2027-03"]],
  ["America/Los_Angeles", "2027-01-01T03:00:00.000Z", "2026-12-31", ["2027-01", "2027-02"]],
])("starts after the household's own month in %s, at one day for every rate", async (zone, instant, ownDate, expected) => {
  // The zone changes after the first read; the projection keeps the day it started with.
  readZone.mockReturnValueOnce(zone).mockReturnValue("Pacific/Kiritimati");
  readRules.mockResolvedValue([{ ...bill, verifiedCurrency: "USD" }]);
  const balance = { accountId: "account", accountName: "Checking", accountType: "checking", currency: "USD",
    balance: new Money("100.00", "USD"), isActive: true };
  const at = new Date(instant);

  const domestic = await projectCashFlow({ actor, currency: "USD", balances: [], months: 2, asOf: at });
  expect(domestic.map(point => point.month)).toEqual(expected);
  expect(readQuotes).not.toHaveBeenCalled();

  readZone.mockReset(); readZone.mockReturnValueOnce(zone).mockReturnValue("Pacific/Kiritimati");
  const foreign = await projectCashFlow({ actor, currency: "ZMW", balances: [balance], months: 2, asOf: at });
  expect(foreign.map(point => point.month)).toEqual(expected);
  const days = readQuotes.mock.calls.map(call => call[3]);
  expect(days.length).toBeGreaterThan(1);
  for (const used of days) expect(used).toEqual({ asOf: at, ownDate, utcDate: instant.slice(0, 10) });
});

it("keeps a known rule out of months before its first due date", async () => {
  readRules.mockResolvedValue([{ ...bill, nextDueDate: "2026-12-31" }]);
  const points = await projectCashFlow({ actor, currency: "ZMW", balances: [], months: 2, asOf });
  expect(points.map(month => month.outflow?.toString())).toEqual(["0.00", "433.00"]);
});
