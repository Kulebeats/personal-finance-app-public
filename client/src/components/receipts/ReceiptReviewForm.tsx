import { useForm } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "../ui/form";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../ui/popover";
import { cn } from "@/lib/utils";
import type { OcrExtractedData } from "@shared/schema";
import { useEffect, useState } from "react";
import { useMerchants } from "../../hooks/use-settings";
import { notifyInvalidSubmit } from "@/lib/forms/notifyInvalidSubmit";

const RECEIPT_FIELD_LABELS = { merchantName: "Merchant", amount: "Total Amount", date: "Date", tax: "Tax" };

/** The dialog's footer button submits this form, so a correction is what gets saved. */
export const RECEIPT_REVIEW_FORM_ID = "receipt-review-form";

const amountPattern = /^\d+(\.\d{1,2})?$/;
const receiptReviewSchema = z.object({
  merchantName: z.string().max(255),
  amount: z.string().regex(amountPattern, "Enter the total, for example 125.50")
    .refine((amount) => /[1-9]/.test(amount), "The total must be more than zero"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Enter the date on the receipt"),
  tax: z.string().regex(amountPattern, "Enter the tax, for example 12.50").or(z.literal("")),
});
type ReceiptReview = z.infer<typeof receiptReviewSchema>;

interface ReceiptReviewFormProps {
  initialData?: OcrExtractedData;
  onSubmit: (data: OcrExtractedData) => void;
}

export function ReceiptReviewForm({
  initialData,
  onSubmit,
}: ReceiptReviewFormProps) {
  const [merchantOpen, setMerchantOpen] = useState(false);
  const { data: merchants = [], isLoading: merchantsLoading } = useMerchants();

  const form = useForm<ReceiptReview>({
    resolver: zodResolver(receiptReviewSchema),
    defaultValues: {
      merchantName: initialData?.merchantName || "",
      amount: initialData?.amount || "",
      date: initialData?.date || "",
      tax: initialData?.tax || "",
    },
  });

  // Update form when initialData changes (e.g. after OCR completes)
  useEffect(() => {
    if (initialData) {
      form.reset({
        merchantName: initialData.merchantName || "",
        amount: initialData.amount || "",
        date: initialData.date || "",
        tax: initialData.tax || "",
      });
    }
  }, [initialData, form]);

  return (
    <Form {...form}>
      <form id={RECEIPT_REVIEW_FORM_ID} onSubmit={form.handleSubmit(onSubmit, notifyInvalidSubmit(RECEIPT_FIELD_LABELS))} className="space-y-4">
        <FormField
          control={form.control}
          name="merchantName"
          render={({ field }) => {
            // Check if OCR-detected name is different from any existing merchant
            const ocrName = initialData?.merchantName;
            const ocrNameIsNew = ocrName && !merchants.some(
              (m) => m.name.toLowerCase() === ocrName.toLowerCase()
            );

            return (
              <FormItem className="flex flex-col">
                <FormLabel>Merchant</FormLabel>
                <Popover open={merchantOpen} onOpenChange={setMerchantOpen}>
                  <PopoverTrigger asChild>
                    <FormControl>
                      <Button
                        variant="outline"
                        role="combobox"
                        aria-expanded={merchantOpen}
                        className={cn(
                          "w-full justify-between font-normal",
                          !field.value && "text-muted-foreground"
                        )}
                      >
                        {field.value || "Select merchant..."}
                        <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                      </Button>
                    </FormControl>
                  </PopoverTrigger>
                  <PopoverContent className="w-[300px] p-0" align="start">
                    <Command>
                      <CommandInput placeholder="Search merchants..." />
                      <CommandList>
                        <CommandEmpty>
                          {merchantsLoading ? "Loading..." : "No merchant found."}
                        </CommandEmpty>
                        {/* Show OCR-detected name as option if it's new */}
                        {ocrNameIsNew && (
                          <CommandGroup heading="From Receipt">
                            <CommandItem
                              value={ocrName}
                              onSelect={() => {
                                field.onChange(ocrName);
                                setMerchantOpen(false);
                              }}
                            >
                              <Check
                                className={cn(
                                  "mr-2 h-4 w-4",
                                  field.value === ocrName
                                    ? "opacity-100"
                                    : "opacity-0"
                                )}
                              />
                              {ocrName}
                              <span className="ml-auto text-xs text-muted-foreground">New</span>
                            </CommandItem>
                          </CommandGroup>
                        )}
                        <CommandGroup heading="Existing Merchants">
                          {merchants.map((merchant) => (
                            <CommandItem
                              key={merchant.id}
                              value={merchant.name}
                              onSelect={() => {
                                field.onChange(merchant.name);
                                setMerchantOpen(false);
                              }}
                            >
                              <Check
                                className={cn(
                                  "mr-2 h-4 w-4",
                                  field.value === merchant.name
                                    ? "opacity-100"
                                    : "opacity-0"
                                )}
                              />
                              {merchant.name}
                            </CommandItem>
                          ))}
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
                <FormMessage />
              </FormItem>
            );
          }}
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
