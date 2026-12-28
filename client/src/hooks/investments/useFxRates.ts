/**
 * FX rate history for the exchange-rate chart. The household's own rates are
 * entered in Settings (HouseholdSection/components/ExchangeRates).
 *
 * @module hooks/investments/useFxRates
 */

import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "../../lib/queryClient";
import { investmentKeys } from "./keys";

export function useFXHistorical(
  from: string = "USD",
  to: string = "ZMW",
  limit: number = 365
) {
  return useQuery({
    queryKey: investmentKeys.fxHistorical(from, to, limit),
    queryFn: async () => {
      const response = await apiRequest(
        "GET",
        `/api/investments/analytics/fx-historical?from=${from}&to=${to}&limit=${limit}`
      );
      const { data } = await response.json() as { data: { date: string; rate: number }[] };
      return data;
    },
    staleTime: 15 * 60 * 1000, // FX rates don't change every second
  });
}
