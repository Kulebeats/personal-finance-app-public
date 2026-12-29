import { isZeroMoneyDto } from "@/lib/money";
import { isCurrencyCode } from "@shared/denomination";
import type { ReportsSpendingBreakdownResponse } from "@shared/reports";

type BreakdownRequest = { from: string; to: string; groupBy: "merchant" | "categoryGroup" };
type ExactMoney = { amount: `${number}`; currency: string };
type BreakdownItem = ReportsSpendingBreakdownResponse["items"][number] & { value: ExactMoney };

function isReportMoney(value: unknown, currency: string): value is ExactMoney {
  return value != null && typeof value === "object" && "amount" in value && "currency" in value &&
    typeof value.amount === "string" && /^-?\d+(?:\.\d+)?$/.test(value.amount) && value.currency === currency;
}

export function readSpendingBreakdown(data: ReportsSpendingBreakdownResponse | undefined, request: BreakdownRequest) {
  const range = data?.range;
  const currency = range?.baseCurrency;
  if (!data || !range || range.from !== request.from || range.to !== request.to || data.groupBy !== request.groupBy ||
    !isCurrencyCode(currency) || !isReportMoney(data.total, currency) ||
    !Array.isArray(data.items)) return null;
  // These requests have a nonzero limit. An empty result has no row supplying the grand total.
  if (data.items.length === 0 && !isZeroMoneyDto(data.total)) return null;

  const items: BreakdownItem[] = [];
  for (const item of data.items) {
    if (!item || typeof item.id !== "string" || typeof item.label !== "string" || item.entityType !== request.groupBy ||
      !Number.isFinite(item.percent) || (item.color !== undefined && typeof item.color !== "string") ||
      !isReportMoney(item.value, currency)) return null;
    items.push({ ...item, value: item.value });
  }
  return { total: data.total, items };
}
