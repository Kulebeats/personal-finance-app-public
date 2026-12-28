import { useForm } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { Input } from "../ui/input";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "../ui/form";
import type { OcrExtractedData } from "@shared/schema";
import { useEffect, useLayoutEffect } from "react";
import { MAX_MERCHANT_NAME_LENGTH, ReceiptMerchantPicker } from "./ReceiptMerchantPicker";
import { notifyInvalidSubmit } from "@/lib/forms/notifyInvalidSubmit";

const RECEIPT_FIELD_LABELS = { merchantName: "Merchant", amount: "Total Amount", date: "Date", tax: "Tax" };

/** The dialog's footer button submits this form, so a correction is what gets saved. */
export const RECEIPT_REVIEW_FORM_ID = "receipt-review-form";

const amountPattern = /^\d+(\.\d{1,2})?$/;
const receiptReviewSchema = z.object({
  merchantName: z.string().max(MAX_MERCHANT_NAME_LENGTH),
  amount: z.string().regex(amountPattern, "Enter the total, for example 125.50")
    .refine((amount) => /[1-9]/.test(amount), "The total must be more than zero"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Enter the date on the receipt"),
  tax: z.string().regex(amountPattern, "Enter the tax, for example 12.50").or(z.literal("")),
});
type ReceiptReview = z.infer<typeof receiptReviewSchema>;

interface ReceiptReviewFormProps {
  initialData?: OcrExtractedData;
  onSubmit: (data: OcrExtractedData) => void;
  onDirtyChange: (dirty: boolean) => void;
}

export function ReceiptReviewForm({
  initialData,
  onSubmit,
  onDirtyChange,
}: ReceiptReviewFormProps) {
  const merchantName = initialData?.merchantName || "";
  const amount = initialData?.amount || "";
  const date = initialData?.date || "";
  const tax = initialData?.tax || "";
  const form = useForm<ReceiptReview>({
    resolver: zodResolver(receiptReviewSchema),
    defaultValues: { merchantName, amount, date, tax },
  });
  const { reset, formState: { dirtyFields } } = form;
  const hasDirtyFields = Object.keys(dirtyFields).length > 0;

  useEffect(() => {
    reset({ merchantName, amount, date, tax }, { keepDirtyValues: true });
  }, [reset, merchantName, amount, date, tax]);

  useLayoutEffect(() => {
    onDirtyChange(hasDirtyFields);
  }, [onDirtyChange, hasDirtyFields]);

  return (
    <Form {...form}>
      <form id={RECEIPT_REVIEW_FORM_ID} onSubmit={form.handleSubmit(onSubmit, notifyInvalidSubmit(RECEIPT_FIELD_LABELS))} className="space-y-4">
        <FormField
          control={form.control}
          name="merchantName"
          render={({ field }) => (
            <FormItem className="flex flex-col">
              <FormLabel>Merchant</FormLabel>
              <ReceiptMerchantPicker
                value={field.value}
                scannedName={initialData?.merchantName}
                onChange={field.onChange}
              />
              <FormMessage />
            </FormItem>
          )}
        />

        <div className="grid grid-cols-2 gap-4">
          <FormField
            control={form.control}
            name="amount"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Total Amount</FormLabel>
                <FormControl>
                  <Input
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="date"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Date</FormLabel>
                <FormControl>
                  <Input type="date" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <FormField
          control={form.control}
          name="tax"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Tax (Optional)</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  step="0.01"
                  placeholder="0.00"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </form>
    </Form>
  );
}
