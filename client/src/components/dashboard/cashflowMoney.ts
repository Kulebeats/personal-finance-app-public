/** Check a displayed amount against the reporting unit before formatting or calculating with it. */
export function isCashflowMoney(value: unknown, currency: unknown): value is { amount: `${number}`; currency: string } {
  return typeof currency === "string" && currency.length > 0 && currency.trim() === currency &&
    value != null && typeof value === "object" && "amount" in value && "currency" in value &&
    typeof value.amount === "string" && /^-?\d+(?:\.\d+)?$/.test(value.amount) && value.currency === currency;
}
