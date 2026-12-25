import React, { useEffect, useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { getDaysInMonth } from "date-fns";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { BirthdayLabel } from "./BirthdayPicker/components/BirthdayLabel";
import { BIRTHDAY_MONTHS, calculateAge } from "./BirthdayPicker/birthday-date";

interface BirthdayPickerProps {
  date: Date | null;
  onChange: (date: Date) => void;
  error?: string;
  hideYear?: boolean;
  onHideYearChange?: (hide: boolean) => void;
  tooltip?: string | React.ReactNode;
}

export function BirthdayPicker({
  date,
  onChange,
  error,
  hideYear,
  onHideYearChange,
  tooltip,
}: BirthdayPickerProps) {
  const { toast } = useToast();
  const [day, setDay] = useState<string>(date ? date.getDate().toString() : "");
  const [month, setMonthState] = useState<string>(
    date ? (date.getMonth() + 1).toString() : "",
  );
  const [year, setYearState] = useState<string>(
    date ? date.getFullYear().toString() : "",
  );

  // Constants
  const currentYear = new Date().getFullYear();
  const minAge = 18;
  const maxYear = currentYear - minAge;
  // No minimum year - allow any reasonable year (100+ years back is plenty)
  const minYear = currentYear - 120;

  const months = BIRTHDAY_MONTHS;

  const years = Array.from({ length: maxYear - minYear + 1 }, (_, i) =>
    (maxYear - i).toString(),
  );

  const daysInMonth =
    month && year
      ? getDaysInMonth(new Date(parseInt(year), parseInt(month) - 1))
      : 31;

  const days = Array.from({ length: daysInMonth }, (_, i) =>
    (i + 1).toString(),
  );

  // Update internal state when prop changes
  useEffect(() => {
    if (date) {
      setDay(date.getDate().toString());
      setMonthState((date.getMonth() + 1).toString());
      setYearState(date.getFullYear().toString());
    }
  }, [date]);

  // Handle changes
  const handleDateChange = (type: "day" | "month" | "year", value: string) => {
    let newDay = day;
    let newMonth = month;
    let newYear = year;

    if (type === "day") {
      setDay(value);
      newDay = value;
    } else if (type === "month") {
      setMonthState(value);
      newMonth = value;
      // Adjust day if it exceeds new month's days
      const maxDays = getDaysInMonth(
        new Date(parseInt(newYear || "2000"), parseInt(value) - 1),
      );
      if (parseInt(newDay) > maxDays) {
        setDay(maxDays.toString());
        newDay = maxDays.toString();
      }
    } else if (type === "year") {
      setYearState(value);
      newYear = value;
    }

    // Only fire onChange if we have a full date
    if (newDay && newMonth && newYear) {
      const newDate = new Date(
        parseInt(newYear),
        parseInt(newMonth) - 1,
        parseInt(newDay),
      );

      // Check if user is under 18 and show toast warning
      const age = calculateAge(newDate);
      if (age < 18) {
        toast({
          title: "Age Requirement",
          description:
            "You must be at least 18 years old to use this service. Please enter a valid date of birth.",
          variant: "destructive",
        });
        // Reset to max allowed year (18 years ago)
        const correctedYear = maxYear.toString();
        setYearState(correctedYear);
        const correctedDate = new Date(
          maxYear,
          parseInt(newMonth) - 1,
          parseInt(newDay),
        );
        onChange(correctedDate);
        return;
      }

      onChange(newDate);
    }
  };

  return (
    <div className="space-y-2 group">
      <BirthdayLabel tooltip={tooltip} />

      <div className="grid grid-cols-3 gap-2">
        {/* Month */}
        <Select
          value={month}
          onValueChange={(val) => handleDateChange("month", val)}
        >
          <SelectTrigger aria-label="Birth month"
            className={cn(
              "input-glass focus:ring-ring transition-all duration-200 focus:scale-[1.02]",
              !month && "text-muted-foreground",
            )}
          >
            <SelectValue placeholder="Month" />
          </SelectTrigger>
          <SelectContent>
            {months.map((m) => (
              <SelectItem key={m.value} value={m.value}>
                {m.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* Day */}
        <Select
          value={day}
          onValueChange={(val) => handleDateChange("day", val)}
        >
          <SelectTrigger aria-label="Birth day"
            className={cn(
              "input-glass focus:ring-ring transition-all duration-200 focus:scale-[1.02]",
              !day && "text-muted-foreground",
            )}
          >
            <SelectValue placeholder="Day" />
          </SelectTrigger>
          <SelectContent>
            {days.map((d) => (
              <SelectItem key={d} value={d}>
                {d}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* Year */}
        <div className="relative">
          <input
            type="text"
            aria-label="Birth year"
            inputMode="numeric"
            value={year}
            onChange={(e) => {
              const value = e.target.value.replace(/\D/g, ""); // Only digits
              if (value.length <= 4) {
                setYearState(value);

                // Only validate and update if we have a complete 4-digit year
                if (value.length === 4) {
                  const yearNum = parseInt(value);

                  // Check if year is in valid range
                  if (yearNum < minYear || yearNum > maxYear) {
                    toast({
                      title: "Age Requirement",
                      description: `You must be at least 18 years old. Please enter a year between ${minYear} and ${maxYear}.`,
                      variant: "destructive",
                    });
                    // Reset to max allowed year (18 years ago)
                    setTimeout(() => {
                      setYearState(maxYear.toString());
                      if (day && month) {
                        const correctedDate = new Date(
                          maxYear,
                          parseInt(month) - 1,
                          parseInt(day),
                        );
                        onChange(correctedDate);
                      }
                    }, 100);
                    return;
                  }

                  // Valid year, update if we have full date
                  if (day && month) {
                    handleDateChange("year", value);
                  }
                }
              }
            }}
            onBlur={() => {
              // Validate on blur as well
              if (year && year.length === 4) {
                const yearNum = parseInt(year);
                if (yearNum > maxYear) {
                  toast({
                    title: "Age Requirement",
                    description: `You must be at least 18 years old. Year cannot exceed ${maxYear}.`,
                    variant: "destructive",
                  });
                  setYearState(maxYear.toString());
                  if (day && month) {
                    const correctedDate = new Date(
                      maxYear,
                      parseInt(month) - 1,
                      parseInt(day),
                    );
                    onChange(correctedDate);
                  }
                }
              }
            }}
            placeholder="YYYY"
            maxLength={4}
            className={cn(
              "flex h-10 max-md:h-11 w-full rounded-md border border-input input-glass px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 transition-all duration-200 focus:scale-[1.02]",
              !year && "text-muted-foreground",
            )}
          />
        </div>
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}

      {onHideYearChange && (
        <div className="flex items-center space-x-2 mt-2">
          <Checkbox
            id="hideYear"
            checked={hideYear}
            onCheckedChange={(checked) => onHideYearChange(checked === true)}
          />
          <label
            htmlFor="hideYear"
            className="text-xs text-muted-foreground cursor-pointer select-none"
          >
            Hide birth year from public profile
          </label>
        </div>
      )}
    </div>
  );
}
