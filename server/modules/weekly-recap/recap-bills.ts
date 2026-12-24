import type { RecapBillTotalGap } from "@shared/weekly-recap";
import { Money } from "../../core/money";

type RecapBill = { amount: string; currency: string | null; amountType: string | null };
type RecapBillTotal =
  | { money: Money; isEstimate: boolean }
  | { money: null; gap: RecapBillTotalGap };

/**
 * OPS-006: the one total rule for the recap e-mail and the in-app recap. Bills
 * are added only when all of them share one proven currency and say whether
 * their amount is fixed or an estimate; nothing is converted or assumed.
 */
export function totalRecapBills(bills: readonly RecapBill[]): RecapBillTotal {
  const currency = bills[0]?.currency;
  if (!currency || bills.some(bill => bill.currency !== currency)) return { money: null, gap: "CURRENCY_UNRECORDED" };
  if (bills.some(bill => bill.amountType !== "fixed" && bill.amountType !== "variable")) {
    return { money: null, gap: "AMOUNT_TYPE_UNRECORDED" };
  }
  return {
    money: bills.reduce((sum, bill) => sum.add(new Money(bill.amount, currency)), Money.zero(currency)),
    isEstimate: bills.some(bill => bill.amountType === "variable"),
  };
}
