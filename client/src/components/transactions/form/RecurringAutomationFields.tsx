import { UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
} from "@/components/ui/form";
import { Checkbox } from "@/components/ui/checkbox";
import { TransactionFormValues } from "./schema";
import { RecurringEndDateField } from "./RecurringEndDateField";

/**
 * RecurringAutomationFields - Extracted from RecurringSettingsSection (Rule 2 LOC)
 * Auto-link, auto-mark-reviewed, subscription and trial end date.
 */
interface RecurringAutomationFieldsProps {
  form: UseFormReturn<TransactionFormValues>;
  isSubscription: boolean | undefined;
}

export function RecurringAutomationFields({
  form,
  isSubscription,
}: RecurringAutomationFieldsProps) {
  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <FormField
          control={form.control}
          name="recurringAutoLinkEnabled"
          render={({ field }) => (
            <FormItem className="flex flex-row items-center space-x-3 space-y-0">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
              <FormLabel className="font-normal">
                Auto-link transactions
              </FormLabel>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="recurringAutoMarkReviewed"
          render={({ field }) => (
            <FormItem className="flex flex-row items-center space-x-3 space-y-0">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
              <FormLabel className="font-normal">
                Auto-mark reviewed
              </FormLabel>
            </FormItem>
          )}
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <FormField
          control={form.control}
          name="recurringIsSubscription"
          render={({ field }) => (
            <FormItem className="flex flex-row items-center space-x-3 space-y-0">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
              <FormLabel className="font-normal">Subscription</FormLabel>
            </FormItem>
          )}
        />

        {isSubscription && (
          <RecurringEndDateField
            control={form.control}
            name="recurringTrialEndDate"
            label="Trial End Date"
            placeholder="Select trial end date"
          />
        )}
      </div>
    </>
  );
}
