import { useState } from "react";
import type { Control } from "react-hook-form";
import { format, startOfDay } from "date-fns";
import { CalendarIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { calendarDateAsLocalDate, useHouseholdCalendarToday } from "@/lib/calendarZone";
import { cn } from "@/lib/utils";
import type { TransactionFormValues } from "./schema";

interface RecurringEndDateFieldProps {
  control: Control<TransactionFormValues>;
  name: "recurringEndDate" | "recurringTrialEndDate";
  label: string;
  placeholder: string;
}

export function RecurringEndDateField({ control, name, label, placeholder }: RecurringEndDateFieldProps) {
  // Opening rerenders the field so the household day is fresh after midnight.
  const [open, setOpen] = useState(false);
  const householdDay = useHouseholdCalendarToday();
  const today = calendarDateAsLocalDate(householdDay);
  // DayPicker reads its default month on mount.
  const householdMonth = householdDay.slice(0, 7);

  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem className="flex flex-col">
          <FormLabel>{label}</FormLabel>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <FormControl>
                <Button
                  variant="outline"
                  className={cn(
                    "w-full pl-3 text-left font-normal",
                    !field.value && "text-muted-foreground",
                  )}
                >
                  {field.value ? format(field.value, "PPP") : <span>{placeholder}</span>}
                  <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                </Button>
              </FormControl>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <Calendar
                key={householdMonth}
                mode="single"
                selected={field.value}
                today={today}
                defaultMonth={field.value ?? today}
                onSelect={field.onChange}
                disabled={(day) => startOfDay(day) <= today}
                initialFocus
              />
            </PopoverContent>
          </Popover>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
