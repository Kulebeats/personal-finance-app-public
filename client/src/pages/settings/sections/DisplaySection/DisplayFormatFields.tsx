import { Controller, UseFormReturn } from "react-hook-form";
import { DisplayFormData } from "@/features/settings/schemas/displaySchema";
import { FormField } from "@/features/settings/components/FormField";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TIMEZONES } from "@/data/timezones";

/**
 * DisplayFormatFields - Extracted from DisplayForm (Rule 2 LOC)
 * Timezone, number format, date format, first day of week and view mode selects.
 */
interface DisplayFormatFieldsProps {
  form: UseFormReturn<DisplayFormData>;
}

export function DisplayFormatFields({ form }: DisplayFormatFieldsProps) {
  return (
    <>
      {/* Display Timezone */}
      <Controller
        name="timezone"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="Display Timezone"
            error={form.formState.errors.timezone?.message}
          >
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select display timezone"
              >
                <SelectValue placeholder="Select timezone..." />
              </SelectTrigger>
              <SelectContent className="max-h-[300px]">
                {TIMEZONES.map((tz) => (
                  <SelectItem key={tz.value} value={tz.value}>
                    {tz.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
        )}
      />

      {/* Number Format */}
      <Controller
        name="numberFormat"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="Number Format"
            error={form.formState.errors.numberFormat?.message}
          >
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select number format"
              >
                <SelectValue placeholder="Select format..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="US">1,000.00 (US style)</SelectItem>
                <SelectItem value="EU">
                  1.000,00 (European style)
                </SelectItem>
              </SelectContent>
            </Select>
          </FormField>
        )}
      />

      {/* Date Format */}
      <Controller
        name="dateFormat"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="Date Format"
            error={form.formState.errors.dateFormat?.message}
          >
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select date format"
              >
                <SelectValue placeholder="Select format..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="MM/DD/YYYY">
                  MM/DD/YYYY (12/31/2025)
                </SelectItem>
                <SelectItem value="DD/MM/YYYY">
                  DD/MM/YYYY (31/12/2025)
                </SelectItem>
                <SelectItem value="YYYY-MM-DD">
                  YYYY-MM-DD (2025-12-31)
                </SelectItem>
              </SelectContent>
            </Select>
          </FormField>
        )}
      />

      {/* First Day of Week */}
      <Controller
        name="firstDayOfWeek"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="First Day of Week"
            error={form.formState.errors.firstDayOfWeek?.message}
          >
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select first day of week"
              >
                <SelectValue placeholder="Select day..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="Sunday">Sunday</SelectItem>
                <SelectItem value="Monday">Monday</SelectItem>
              </SelectContent>
            </Select>
          </FormField>
        )}
      />

      {/* View Mode */}
      <Controller
        name="viewMode"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="View Mode"
            error={form.formState.errors.viewMode?.message}
          >
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select view mode"
              >
                <SelectValue placeholder="Select mode..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="comfortable">
                  Comfortable (more spacing)
                </SelectItem>
                <SelectItem value="compact">
                  Compact (denser layout)
                </SelectItem>
              </SelectContent>
            </Select>
          </FormField>
        )}
      />
    </>
  );
}
