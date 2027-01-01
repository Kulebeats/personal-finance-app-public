import { isZeroMoneyDto } from "@/lib/money";
import { isCurrencyCode } from "@shared/denomination";
import { shiftCalendarDate } from "@shared/household-calendar";
import { isCanonicalImportDate, normalizeImportDate } from "@shared/import-date";
import type { ReportsInterval, ReportsSpendingTrendResponse } from "@shared/reports";

type TrendRequest = { from: string; to: string; interval: ReportsInterval; compare?: "previous_period" };
type TrendAmount = { amount: `${number}`; currency: string };
export type ComparisonAvailability = "none" | "unavailable" | "partial" | "available";
export type TrendPoint = {
  day: string;
  current: number;
  previous: number | null;
  amounts: { current: TrendAmount; previous?: TrendAmount };
};

function isTrendAmount(value: unknown, currency: string): value is TrendAmount {
  return value != null && typeof value === "object" && "amount" in value && "currency" in value &&
    typeof value.amount === "string" && /^-?\d+(?:\.\d+)?$/.test(value.amount) && value.currency === currency;
}

function calendarDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = value.slice(0, 10);
  if (!isCanonicalImportDate(day)) return null;
  if (value === day) return day;
  // A timestamp's written date names the bucket, independent of the viewer's time zone.
  return value[10]?.toUpperCase() === "T" && normalizeImportDate(value).dateString === day ? day : null;
}

function utcDate(day: string) {
  return new Date(`${day}T00:00:00Z`);
}

function bucketStart(day: string, interval: ReportsInterval): string {
  if (interval === "month") return `${day.slice(0, 7)}-01`;
  if (interval === "week") return shiftCalendarDate(day, -((utcDate(day).getUTCDay() + 6) % 7));
  return day;
}

function tickFormat(interval: ReportsInterval) {
  const options: Intl.DateTimeFormatOptions = { timeZone: "UTC" };
  if (interval !== "day") options.month = "short";
  if (interval !== "month") options.day = "numeric";
  return new Intl.DateTimeFormat(undefined, options);
}

export function readSpendingTrend(data: ReportsSpendingTrendResponse | undefined, request: TrendRequest) {
  const range = data?.range;
  const currency = range?.baseCurrency;
  const total = data?.totals?.current;
  const previousTotal = data?.totals?.previous;
  const change = data?.totals?.changePct;
  const expectedCompare = request.compare ?? "none";
  if (!data || !range || range.from !== request.from || range.to !== request.to || range.interval !== request.interval ||
    !isCanonicalImportDate(range.from) || !isCanonicalImportDate(range.to) || range.from > range.to ||
    data.compare !== expectedCompare || !isCurrencyCode(currency) || !isTrendAmount(total, currency) ||
    (previousTotal !== undefined && (!request.compare || !isTrendAmount(previousTotal, currency))) ||
    (change !== undefined && (!request.compare || !Number.isFinite(change))) || !Array.isArray(data.series)) return null;

  if (data.series.length === 0 && (!isZeroMoneyDto(total) || (previousTotal && !isZeroMoneyDto(previousTotal)))) return null;

  const format = tickFormat(range.interval);
  const earliest = bucketStart(range.from, range.interval);
  const points: TrendPoint[] = [];
  let lastDay = "";
  for (const row of data.series) {
    const date = calendarDay(row?.date);
    const currentAmount = row?.current;
    const previousAmount = row?.previous;
    if (!date || date < earliest || date > range.to || date <= lastDay || bucketStart(date, range.interval) !== date ||
      !isTrendAmount(currentAmount, currency) ||
      (previousAmount !== undefined && (!request.compare || !isTrendAmount(previousAmount, currency)))) return null;

    const current = Number(currentAmount.amount);
    const previous = previousAmount === undefined ? null : Number(previousAmount.amount);
    if (!Number.isFinite(current) || (previous !== null && !Number.isFinite(previous))) return null;
    points.push({ day: format.format(utcDate(date)), current, previous,
      amounts: { current: currentAmount, previous: previousAmount } });
    lastDay = date;
  }

  let comparison: ComparisonAvailability = "none";
  if (request.compare) {
    comparison = !points.some(point => point.previous !== null) ? "unavailable"
      : points.some(point => point.previous === null) ? "partial" : "available";
  }
  return { currency, total, points, comparison };
}
