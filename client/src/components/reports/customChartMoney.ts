import type { ComponentProps } from "react";
import type { ReportsCustomResponse } from "@shared/reports";
import type { ChartTooltipContent } from "@/components/ui/chart";
import { isSameMoney } from "@/lib/money";
import { formatBreakdownMoney, readBreakdownMoney } from "./breakdownMoney";

export type CustomChartDatum = ReportsCustomResponse["data"][number] & { reportRowIndex?: number };
export type ChartTooltipFormatter = NonNullable<ComponentProps<typeof ChartTooltipContent>["formatter"]>;

function readProjectedMoney(raw: unknown, currency: string | undefined, value: number) {
  const money = readBreakdownMoney(raw, currency);
  return money && Number(money.amount) === value ? money : null;
}

function formatLegacyMoney(value: number, formatValue: (value: number) => string) {
  const cents = Math.round(value * 100);
  // A numeric-only response can stand for an amount only if its cent value is unambiguous.
  if (!Number.isSafeInteger(cents) || cents / 100 !== value
    || (cents - 1) / 100 === value || (cents + 1) / 100 === value) return null;
  return formatValue(value);
}

export function customChartMoney(report: ReportsCustomResponse, currency: string | undefined, formatValue: (value: number) => string) {
  const money = report.money;
  const points = money?.points;
  const data: CustomChartDatum[] = money === undefined ? report.data
    : report.data.map((row, reportRowIndex) => ({ ...row, reportRowIndex }));

  function point(value: unknown, series: "primary" | "secondary", payload: unknown) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    if (money === undefined) return formatLegacyMoney(value, formatValue);

    if (!Array.isArray(points) || points.length !== data.length || !payload || typeof payload !== "object"
      || !("reportRowIndex" in payload) || typeof payload.reportRowIndex !== "number"
      || !Number.isInteger(payload.reportRowIndex)) return null;
    const index = payload.reportRowIndex;
    const chartRow = report.data[index];
    const exactRow = points[index];
    if (!chartRow || !exactRow || chartRow.label !== exactRow.label || chartRow.groupKey !== exactRow.groupKey
      || (exactRow.groupKey !== undefined && typeof exactRow.groupKey !== "string") || value !== chartRow[series]) return null;

    const amount = readProjectedMoney(exactRow[series], currency, value);
    const netWorth = report.netWorth;
    if (!amount || (netWorth?.status === "recorded" && series === "primary" && index === data.length - 1
      && !isSameMoney(amount, netWorth.value))) return null;
    return formatBreakdownMoney(amount);
  }

  function average(value: number) {
    if (money === undefined) return formatLegacyMoney(value, formatValue);
    const amount = readProjectedMoney(money?.totals?.average, currency, value);
    return amount ? formatBreakdownMoney(amount) : null;
  }

  return { data, point, average };
}
