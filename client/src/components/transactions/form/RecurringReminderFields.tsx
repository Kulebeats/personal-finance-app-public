import { UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { TransactionFormValues } from "./schema";

/**
 * RecurringReminderFields - Extracted from RecurringSettingsSection (Rule 2 LOC)
 * Reminder days and the email/push/in-app reminder checkboxes.
 */
interface RecurringReminderFieldsProps {
  form: UseFormReturn<TransactionFormValues>;
}

export function RecurringReminderFields({ form }: RecurringReminderFieldsProps) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      <FormField
        control={form.control}
        name="recurringReminderDays"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Reminder Days</FormLabel>
            <FormControl>
              <Input
                type="number"
                min={0}
                max={30}
                placeholder="e.g. 3"
                {...field}
                onChange={(e) =>
                  field.onChange(
                    e.target.value ? parseInt(e.target.value, 10) : ""
                  )
                }
              />
            </FormControl>
            <FormDescription>
              Days before due date to send reminders.
            </FormDescription>
            <FormMessage />
          </FormItem>
        )}
      />

      <div className="space-y-3">
        <FormField
          control={form.control}
          name="recurringReminderEmail"
          render={({ field }) => (
            <FormItem className="flex flex-row items-center space-x-3 space-y-0">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
              <FormLabel className="font-normal">
                Email reminder
              </FormLabel>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="recurringReminderPush"
          render={({ field }) => (
            <FormItem className="flex flex-row items-center space-x-3 space-y-0">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
              <FormLabel className="font-normal">
                Push reminder
              </FormLabel>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="recurringReminderInApp"
          render={({ field }) => (
            <FormItem className="flex flex-row items-center space-x-3 space-y-0">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </FormControl>
              <FormLabel className="font-normal">
                In-app reminder
              </FormLabel>
            </FormItem>
          )}
        />
      </div>
    </div>
  );
}
