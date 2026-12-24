import type { RecapBillTotalGap } from "./weekly-recap";

/** OPS-006: the recap e-mail and the in-app recap use the same words for what is not known about a bill. */
export const BILL_TOTAL_UNAVAILABLE: Record<RecapBillTotalGap, string> = {
  CURRENCY_UNRECORDED: "Total unavailable because bill currency was not recorded",
  AMOUNT_TYPE_UNRECORDED: "Total unavailable because bill amount type was not recorded",
};

/** `amount` is already formatted, in the bill's currency when `hasCurrency`. */
export function describeBillAmount(amount: string, hasCurrency: boolean, amountType: string | null): string {
  const text = hasCurrency ? amount : `${amount} (currency unrecorded)`;
  if (amountType === "variable") return `Estimated ${text}`;
  return amountType === "fixed" ? text : `${text} (amount type unrecorded)`;
}
