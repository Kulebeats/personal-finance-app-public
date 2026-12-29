import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportsNetWorthResponse } from "@shared/reports";
import { CalculationError } from "../../../core/calculations/errors";
import { netWorthReportRepository } from "../../../repositories/reports";
import { reportsExportService } from "../reports.export.service";
import type { ExportReportInput } from "../reports.validation";

const date = "2026-11-20";
const intent: ExportReportInput = {
  reportType: "networth", format: "csv", scope: "household", interval: "day",
  startDate: date, endDate: date, includeCharts: false, includeForecast: false, forecastMonths: 3,
};
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const complete: ReportsNetWorthResponse = {
  range: { from: date, to: date, interval: "day", baseCurrency: "ZMW" },
  latest: { date, netWorth: zmw("770.00"), assets: zmw("1020.00"), liabilities: zmw("250.00") },
  historyCoverage: "current_only",
  series: [{ id: "Net Worth", data: [{ x: date, y: zmw("770.00") }] }],
};
const generate = () => reportsExportService.generateExportFile("household", "member", "household", intent);

afterEach(() => { vi.restoreAllMocks(); });

describe("Net worth CSV at the report repository boundary", () => {
  it("rejects an omission even when the boolean flag is absent", async () => {
    vi.spyOn(netWorthReportRepository, "getNetWorth").mockResolvedValue({ ...complete, omittedValuations: ["holdings"] });
    await expect(generate()).rejects.toMatchObject({ statusCode: 422, code: "FINANCIAL_DATA_UNAVAILABLE" });
  });

  it("rejects a series amount in a different currency from the row label", async () => {
    vi.spyOn(netWorthReportRepository, "getNetWorth").mockResolvedValue({ ...complete,
      series: [{ id: "Net Worth", data: [{ x: date, y: { amount: "770.00", currency: "USD" } }] }],
    });
    await expect(generate()).rejects.toMatchObject({ statusCode: 422, code: "FINANCIAL_DATA_UNAVAILABLE" });
  });

  it("passes the existing missing-FX error through unchanged", async () => {
    const missing = new CalculationError("MISSING_FX_RATE", { from: "USD", to: "ZMW", date });
    vi.spyOn(netWorthReportRepository, "getNetWorth").mockRejectedValue(missing);
    await expect(generate()).rejects.toBe(missing);
  });
});
