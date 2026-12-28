import { useState } from "react";
import { UseFormReturn } from "react-hook-form";
import { format, startOfDay } from "date-fns";
import { CalendarIcon } from "lucide-react";
import { calendarDateAsLocalDate, useHouseholdCalendarToday } from "@/lib/calendarZone";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { TransactionFormValues } from "./schema";

interface TransactionAmountDateFieldsProps {
  form: UseFormReturn<TransactionFormValues>;
  currency: string;
  type: TransactionFormValues["type"];
}

/** The amount input (tinted by type) and the date picker, side by side. */
export function TransactionAmountDateFields({
  form,
  currency,
  type,
}: TransactionAmountDateFieldsProps) {
  // Opening the picker samples the current household day even if the form stayed mounted overnight.
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const today = calendarDateAsLocalDate(useHouseholdCalendarToday());
  const earliestDay = new Date(1900, 0, 1);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      <FormField
        control={form.control}
        name="amount"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Amount</FormLabel>
            <FormControl>
              <div className="relative">
                <span className="absolute left-3 top-2.5 text-lg font-semibold text-muted-foreground">
                  {currency}
                </span>
                <Input
                  placeholder="0.00"
                  className={cn(
                    "pl-16 text-lg font-semibold transition-colors duration-200",
                    type === "income"
                      ? "text-green-600"
                      : type === "expense"
                      ? "text-red-600"
                      : "text-foreground"
                  )}
                  {...field}
                />
              </div>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="date"
        render={({ field }) => (
          <FormItem className="flex flex-col">
            <FormLabel>Date</FormLabel>
            <Popover open={datePickerOpen} onOpenChange={setDatePickerOpen}>
              <PopoverTrigger asChild>
                <FormControl>
                  <Button
                    variant={"outline"}
                    className={cn(
                      "w-full pl-3 text-left font-normal",
                      !field.value && "text-muted-foreground"
                    )}
                  >
                    {field.value ? (
                      format(field.value, "PPP")
                    ) : (
                      <span>Pick a date</span>
                    )}
                    <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                  </Button>
                </FormControl>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-0" align="start">
                <Calendar
                  mode="single"
                  selected={field.value}
                  today={today}
                  defaultMonth={field.value ?? today}
                  onSelect={field.onChange}
                  disabled={(date) => {
                    const day = startOfDay(date);
                    return day > today || day < earliestDay;
                  }}
                  initialFocus
                />
              </PopoverContent>
            </Popover>
            <FormMessage />
          </FormItem>
        )}
      />
    </div>
  );
}
