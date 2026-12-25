import type { UseFormReturn } from "react-hook-form";
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import type { Account } from "@/lib/api";
import { formatCurrency } from "@/lib/money";
import type { TransactionFormValues } from "./schema";
import { transferCurrencies, transferReceived } from "./transferRate";

interface TransferRateFieldProps {
  form: UseFormReturn<TransactionFormValues>;
  accounts: Account[];
}

/** Shown only for a transfer between two currencies: the rate, and what it makes the other account receive. */
export function TransferRateField({ form, accounts }: TransferRateFieldProps) {
  const pair = transferCurrencies(accounts, form.watch("accountId"), form.watch("toAccountId"));
  if (form.watch("type") !== "transfer" || !pair) return null;
  const received = transferReceived(form.watch("amount"), form.watch("fxRate"), pair.to.currency);

  return (
    <FormField
      control={form.control}
      name="fxRate"
      render={({ field }) => (
        <FormItem>
          <FormLabel>Exchange rate ({pair.to.currency} for 1 {pair.from.currency})</FormLabel>
          <FormControl>
            <Input inputMode="decimal" autoComplete="off" placeholder="e.g. 25.50" {...field} value={field.value ?? ""} />
          </FormControl>
          <FormDescription aria-live="polite">
            {received
              ? `${pair.to.name} receives ${formatCurrency(received)}.`
              : `${pair.from.name} and ${pair.to.name} hold different currencies.`}
          </FormDescription>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
