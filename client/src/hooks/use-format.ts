import { useCallback } from "react";
import { useHouseholdCurrency } from "@/contexts/HouseholdCurrencyContext";
import { useDisplaySettings } from "./use-settings";
import { formatCurrency as formatCurrencyLib } from "@/lib/format";

export function useFormat() {
  const { data: settings } = useDisplaySettings();
  const householdCurrency = useHouseholdCurrency();

  const formatCurrency = useCallback(
    (amount: number | `${number}`, currencyOverride?: string, maximumFractionDigits?: number) => {
      // A household total is in the household's currency (SettingsContext).
      const currency = currencyOverride || (householdCurrency ?? (settings?.currency || "ZMW"));
      const numberFormat = settings?.numberFormat || "US";
      return formatCurrencyLib(amount, currency, numberFormat, maximumFractionDigits);
    },
    [settings, householdCurrency]
  );

  return {
    formatCurrency,
    // Add other formatters here if needed (date, etc)
  };
}
