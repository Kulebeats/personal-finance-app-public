import { useCallback, useEffect, useRef } from "react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { calendarDateAsLocalDate } from "@/lib/calendarZone";
import type { OcrExtractedData } from "@/lib/receiptParser";
import type { TransactionFormValues } from "../form/schema";

type ReceiptAmount = { amount: string; currency: string };
type AutofilledFields = {
  amount?: ReceiptAmount;
  merchant?: { scanned: string; prior: string };
  date?: { scanned: Date; prior: Date };
};

const dirty = { shouldDirty: true };
const chooseAccountMessage = (currency: string) =>
  `The receipt amount is in ${currency}. Choose a ${currency} account or enter the amount for the selected account.`;

export function useReceiptAutofill(
  form: UseFormReturn<TransactionFormValues>,
  accounts?: readonly { id: string; currency: string }[],
) {
  const filled = useRef<AutofilledFields>({});
  const [accountId, amount] = useWatch({ control: form.control, name: ["accountId", "amount"] });
  const readAccountCurrency = (id: string) => accounts?.find(account => account.id === id)?.currency;
  const accountCurrency = readAccountCurrency(accountId);

  const clearAmount = useCallback(() => {
    const previous = filled.current.amount;
    filled.current.amount = undefined;
    if (previous && form.getValues("amount") === previous.amount) form.setValue("amount", "", dirty);
  }, [form]);

  const clearAutofill = useCallback(() => {
    clearAmount();
    if (form.getFieldState("amount").error?.type === "receiptCurrency") form.clearErrors("amount");
    const { merchant, date } = filled.current;
    filled.current = {};
    if (merchant && form.getValues("merchantName") === merchant.scanned) {
      form.setValue("merchantName", merchant.prior, dirty);
    }
    if (date && form.getValues("date")?.getTime() === date.scanned.getTime()) {
      form.setValue("date", date.prior, dirty);
    }
  }, [clearAmount, form]);

  const reportAmountMismatch = useCallback((currency: string) => {
    clearAmount();
    form.setError("amount", { type: "receiptCurrency", message: chooseAccountMessage(currency) });
  }, [clearAmount, form]);

  useEffect(() => {
    const previous = filled.current.amount;
    if (!previous) return;
    if (amount !== previous.amount) filled.current.amount = undefined;
    else if (accountCurrency !== previous.currency) reportAmountMismatch(previous.currency);
  }, [accountCurrency, amount, reportAmountMismatch]);

  function applyAutofill(data: OcrExtractedData) {
    if (data.merchantName && !form.getFieldState("merchantName").isDirty && !form.getValues("merchantId")) {
      filled.current.merchant = { scanned: data.merchantName, prior: form.getValues("merchantName") ?? "" };
      form.setValue("merchantName", data.merchantName, dirty);
    }
    if (data.date && !form.getFieldState("date").isDirty) {
      const scanned = calendarDateAsLocalDate(data.date);
      filled.current.date = { scanned, prior: form.getValues("date") };
      form.setValue("date", scanned, dirty);
    }
    if (form.getValues("amount")) return;
    if (!data.amount || !data.currency) {
      const message = data.amount
        ? "The receipt currency could not be confirmed. Enter the amount for the selected account."
        : "The scan could not confirm the total. Enter the amount from the receipt.";
      form.setError("amount", { type: "receiptCurrency", message });
      return;
    }
    if (readAccountCurrency(form.getValues("accountId")) !== data.currency) {
      form.setError("amount", { type: "receiptCurrency", message: chooseAccountMessage(data.currency) });
      return;
    }
    filled.current.amount = { amount: data.amount, currency: data.currency };
    form.clearErrors("amount");
    form.setValue("amount", data.amount, dirty);
  }

  function checkAutofill({ amount: currentAmount, accountId: currentId }: TransactionFormValues): boolean {
    const previous = filled.current.amount;
    if (!previous || currentAmount !== previous.amount || readAccountCurrency(currentId) === previous.currency) return true;
    reportAmountMismatch(previous.currency);
    return false;
  }

  return { applyAutofill, clearAutofill, checkAutofill };
}
