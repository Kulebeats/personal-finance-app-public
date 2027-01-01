import { useCallback } from "react";
import type { MoneyDto } from "@shared/money";
import { useFormatters } from "@/contexts/SettingsContext";

/**
 * Formats a report amount from the server's own decimal text and currency.
 * Chart coordinates are rounded numbers without a unit, so never print those.
 */
export function useReportMoney(): (money: MoneyDto) => string {
  const { formatCurrency } = useFormatters();
  return useCallback(
    (money: MoneyDto) => formatCurrency(money.amount as `${number}`, money.currency),
    [formatCurrency],
  );
}
