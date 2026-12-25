import { createContext, useContext } from "react";

/**
 * The currency the server works household totals out in. Undefined outside a
 * household session; empty until the household is known, so an amount shows no
 * currency rather than one it is not in.
 */
const HouseholdCurrencyContext = createContext<string | undefined>(undefined);

export const HouseholdCurrencyProvider = HouseholdCurrencyContext.Provider;

export function useHouseholdCurrency(): string | undefined {
  return useContext(HouseholdCurrencyContext);
}
