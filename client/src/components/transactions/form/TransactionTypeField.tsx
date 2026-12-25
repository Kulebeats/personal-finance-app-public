import { UseFormReturn } from "react-hook-form";
import { Loader2, Paperclip } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { AnimatedSegmentedControl } from "./AnimatedSegmentedControl";
import { TransactionFormValues } from "./schema";

export interface ReceiptHandler {
  setScanModalOpen: (open: boolean) => void;
  isOcrProcessing: boolean;
}

interface TransactionTypeFieldProps {
  form: UseFormReturn<TransactionFormValues>;
  isTransferTransaction: boolean;
  disableTransferSelection: boolean;
  receipt: ReceiptHandler;
}

/** The expense / income / transfer switch, with the receipt-scan shortcut. */
export function TransactionTypeField({
  form,
  isTransferTransaction,
  disableTransferSelection,
  receipt,
}: TransactionTypeFieldProps) {
  return (
    <FormField
      control={form.control}
      name="type"
      render={({ field }) => (
        <FormItem className="space-y-1">
          <FormLabel>Type</FormLabel>
          <FormControl>
            <>
              <AnimatedSegmentedControl
                value={field.value}
                onChange={(value) => {
                  if (isTransferTransaction) return;
                  if (disableTransferSelection && value === "transfer") {
                    return;
                  }
                  field.onChange(value);
                }}
                options={[
                  {
                    value: "expense",
                    label: "DEBIT (Expense)",
                    color: "red",
                    disabled: isTransferTransaction,
                  },
                  {
                    value: "income",
                    label: "CREDIT (Income)",
                    color: "green",
                    disabled: isTransferTransaction,
                  },
                  {
                    value: "transfer",
                    label: "TRANSFER",
                    color: "blue",
                    disabled: disableTransferSelection,
                  },
                ]}
              />
              {/* A receipt cannot be attached to a transfer. */}
              {field.value !== "transfer" && <div className="flex justify-end mt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => receipt.setScanModalOpen(true)}
                  disabled={receipt.isOcrProcessing}
                >
                  {receipt.isOcrProcessing ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <Paperclip className="mr-2 h-4 w-4" />
                  )}
                  {receipt.isOcrProcessing
                    ? "Scanning..."
                    : "Scan Receipt to Autofill"}
                </Button>
              </div>}
            </>
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
