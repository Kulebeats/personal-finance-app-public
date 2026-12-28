/** This scope is constant: omitted private/legacy rows must not change metadata. */
export const ACCOUNT_WEALTH_SCOPE = "visible_account_linked" as const;
export interface AccountWealthSummary {
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  currency: string;
  scope: typeof ACCOUNT_WEALTH_SCOPE;
  complete: false;
  valuationDate: string;
  /** The household's own rate covering the date, else a provider's same-day observation. */
  fxPolicy: "household_rate_then_same_day";
}
