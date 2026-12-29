import Decimal from "decimal.js";
import { isCurrencyCode } from "@shared/denomination";
import { isCanonicalImportDate } from "@shared/import-date";
import type { ReportsNetWorthResponse } from "@shared/reports";

export type NetWorthDateRange = { from: string; to: string; interval: "day" | "month" };
export type NetWorthMoney = { amount: `${number}`; currency: string };

function isMoney(value: unknown, currency: string): value is NetWorthMoney {
  return typeof value === "object" && value !== null && "currency" in value && value.currency === currency &&
    "amount" in value && typeof value.amount === "string" && value.amount.trim() === value.amount &&
    /^-?\d+(?:\.\d{1,2})?$/.test(value.amount);
}

const valuationTypes = ["holdings", "tbills", "pensions", "bonds"];

export function readNetWorthReport(report: ReportsNetWorthResponse | null | undefined, expected: NetWorthDateRange) {
  if (!report) return null;
  const { range, latest, series, historyCoverage, incomplete, omittedValuations } = report;
  if (range?.from !== expected.from || range.to !== expected.to || range.interval !== expected.interval ||
      !isCurrencyCode(range.baseCurrency) || range.baseCurrency.length !== 3 || !Array.isArray(series)) return null;
  if (historyCoverage !== undefined && historyCoverage !== "snapshots" && historyCoverage !== "current_only") return null;
  if (incomplete !== undefined && typeof incomplete !== "boolean") return null;
  if (omittedValuations !== undefined && (!Array.isArray(omittedValuations) ||
      omittedValuations.some(kind => !valuationTypes.includes(kind)))) return null;

  const currency = range.baseCurrency;
  const currentOnly = historyCoverage === "current_only";
  const dateInRange = (date: string) => date >= range.from && date <= range.to;
  const validDate = (date: unknown): date is string => typeof date === "string" && isCanonicalImportDate(date) &&
    (currentOnly || dateInRange(date));
  if (!latest || !validDate(latest.date) || !isMoney(latest.netWorth, currency) ||
      (latest.assets !== undefined && !isMoney(latest.assets, currency)) ||
      (latest.liabilities !== undefined && !isMoney(latest.liabilities, currency))) return null;

  const markers = series.filter(line => line?.id === "Net Worth");
  if (markers.length !== 1) return null;
  const captures = new Map<string, NetWorthMoney>();
  for (const line of series) {
    if (!line || typeof line.id !== "string" || !Array.isArray(line.data)) return null;
    for (const point of line.data) {
      if (!point || !validDate(point.x) || !isMoney(point.y, currency)) return null;
      if (line.id !== "Net Worth") continue;
      const earlier = captures.get(point.x);
      if (earlier && !new Decimal(earlier.amount).eq(point.y.amount)) return null;
      captures.set(point.x, point.y);
    }
  }
  const points = [...captures].sort(([a], [b]) => a.localeCompare(b)).map(([x, money]) => ({
    x, value: Number(money.amount), money,
  }));
  const end = points.at(-1);
  if (!end || points.some(point => !Number.isFinite(point.value)) || (currentOnly && points.length !== 1) ||
      end.x !== latest.date || !new Decimal(end.money.amount).eq(latest.netWorth.amount)) return null;

  return {
    date: latest.date, latest: latest.netWorth, points, currentOnly, outsideRange: !dateInRange(latest.date),
    incomplete: incomplete === true || !!omittedValuations?.length, omittedValuations,
  };
}
