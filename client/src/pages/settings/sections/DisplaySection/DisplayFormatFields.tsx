import { Controller, UseFormReturn } from "react-hook-form";
import { isDisplaySelection, weekDays, type DisplayEditorValues } from "./display-editor-data";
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
  form: UseFormReturn<DisplayEditorValues>;
  disabled: boolean;
}

const dateFormats = [["MM/DD/YYYY", "12/31/2025"], ["DD/MM/YYYY", "31/12/2025"], ["YYYY-MM-DD", "2025-12-31"]];
const savedIndianFormat = "IN (saved, shown in US format)";

export function DisplayFormatFields({ form, disabled }: DisplayFormatFieldsProps) {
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
            <Select value={isDisplaySelection(field.value) ? field.value : ""} onValueChange={field.onChange} disabled={disabled}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select display timezone"
              >
                <SelectValue placeholder="Not set (default Africa/Lusaka)" />
              </SelectTrigger>
              <SelectContent className="max-h-[300px]">
                {TIMEZONES.map((tz) => (
                  <SelectItem key={tz.value} value={tz.value}>
                    {tz.label}
                  </SelectItem>
                ))}
                {isDisplaySelection(field.value) && !TIMEZONES.some(tz => tz.value === field.value) &&
                  <SelectItem value={field.value}>{field.value}</SelectItem>}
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
            <Select value={field.value ?? ""} onValueChange={field.onChange} disabled={disabled}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select number format"
              >
                <SelectValue placeholder="Not set (default US)">{field.value === "IN" ? savedIndianFormat : undefined}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="US">1,000.00 (US style)</SelectItem>
                <SelectItem value="EU">
                  1.000,00 (European style)
                </SelectItem>
                {field.value === "IN" && <SelectItem value="IN" disabled>{savedIndianFormat}</SelectItem>}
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
            <Select value={isDisplaySelection(field.value) ? field.value : ""} onValueChange={field.onChange} disabled={disabled}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select date format"
              >
                <SelectValue placeholder="Not set (default MM/DD/YYYY)" />
              </SelectTrigger>
              <SelectContent>
                {dateFormats.map(([value, example]) => <SelectItem key={value} value={value}>{value} ({example})</SelectItem>)}
                {isDisplaySelection(field.value) && !dateFormats.some(([value]) => value === field.value) &&
                  <SelectItem value={field.value}>{field.value}</SelectItem>}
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
            <Select value={field.value ?? ""} onValueChange={field.onChange} disabled={disabled}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select first day of week"
              >
                <SelectValue placeholder="Not set (default Sunday)" />
              </SelectTrigger>
              <SelectContent>
                {weekDays.map(day => <SelectItem key={day} value={day}>{day}</SelectItem>)}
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
            <Select value={field.value ?? ""} onValueChange={field.onChange} disabled={disabled}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select view mode"
              >
                <SelectValue placeholder="Not set (default Comfortable)" />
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
