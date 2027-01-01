import { isCanonicalImportDate } from "@shared/import-date";
import type { GrzTBill } from "@/hooks/useGrzSecurities";
import { parseMoneyString } from "@/lib/money";

const AMOUNT = /^\d{1,13}(?:\.\d{1,2})?$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export interface TBillReceiptRequest {
  readonly operationId: string;
  readonly accountId: string;
  readonly date: string;
  readonly receiptConfirmed: true;
  readonly receivedAmount: { readonly amount: string; readonly currency: "ZMW" };
}

function bookedAmount(value: unknown): string | null {
  if (value === null || typeof value !== "object" || !("amount" in value) || !("currency" in value) ||
      value.currency !== "ZMW" || typeof value.amount !== "string" || value.amount.trim() !== value.amount ||
      !AMOUNT.test(value.amount)) return null;
  return parseMoneyString(value.amount).toFixed(2);
}

export function bookedTBillTerms(bill: Partial<GrzTBill>) {
  const face = bookedAmount(bill.faceValue);
  const principal = bookedAmount(bill.purchasePrice);
  const withheld = bookedAmount(bill.maturityWithholdingTax);
  const proceeds = bookedAmount(bill.maturityNetProceeds);
  const maturity = bill.maturityDate;
  if (!face || !principal || !withheld || !proceeds || typeof maturity !== "string" || !isCanonicalImportDate(maturity)) return null;
  const netInterest = parseMoneyString(proceeds).minus(principal);
  if (parseMoneyString(principal).lte(0) || netInterest.lt(0) ||
      !parseMoneyString(face).minus(withheld).eq(proceeds)) return null;
  return {
    face, principal, withheld, proceeds, maturity, hasInterest: netInterest.gt(0),
    key: JSON.stringify([face, principal, withheld, proceeds, maturity, bill.accountId ?? null]),
  };
}

export function isTBillReceiptDate(date: string, maturity: string, today: string): boolean {
  return isCanonicalImportDate(date) && date >= maturity && date <= today;
}

type SettlementBill = Partial<GrzTBill> & {
  householdId?: unknown;
  settlementOperationId?: unknown;
  settlementReceiptDate?: unknown;
  settlementCashTransactionId?: unknown;
  maturityInvestmentTxId?: unknown;
  maturityIncomeTxId?: unknown;
};

export function isReceiptId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}

export function matchesTBillReceipt(
  value: unknown, billId: string, body: TBillReceiptRequest, termsKey: string, household?: string,
): boolean {
  if (value === null || typeof value !== "object") return false;
  const bill = value as SettlementBill;
  const { settlementCashTransactionId: cash, maturityInvestmentTxId: investment, maturityIncomeTxId: income } = bill;
  if (bill.id !== billId || bill.status !== "matured" || (household && bill.householdId !== household) ||
      bill.settlementOperationId !== body.operationId || bill.settlementReceiptDate !== body.date ||
      !isReceiptId(cash) || !isReceiptId(investment) || cash.toLowerCase() === investment.toLowerCase()) return false;
  const terms = bookedTBillTerms(bill);
  if (!terms || terms.key !== termsKey || terms.proceeds !== body.receivedAmount.amount) return false;
  return terms.hasInterest
    ? isReceiptId(income) && ![cash.toLowerCase(), investment.toLowerCase()].includes(income.toLowerCase())
    : income === null;
}
