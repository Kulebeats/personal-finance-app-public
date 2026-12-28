/** This scope is constant: omitted private/legacy rows must not change metadata. */
export const ACCOUNT_WEALTH_SCOPE = "visible_account_linked" as const;
export interface AccountWealthSummary {
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  currency: string;
  scope: typeof ACCOUNT_WEALTH_SCOPE;
  complete: false;
  /** The household's own calendar date. */
  valuationDate: string;
  /** The household's own rate covering that date, else a provider's observation from the same UTC day. */
  fxPolicy: "household_rate_then_same_day";
}
