import { Controller, UseFormReturn } from "react-hook-form";
import { isDisplaySelection, type DisplayEditorValues } from "./display-editor-data";
import { FormField } from "@/features/settings/components/FormField";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * DisplayAppearanceFields - Extracted from DisplayForm (Rule 2 LOC)
 * Theme and locale selects. Money follows the household's currency, set under Household.
 */
interface DisplayAppearanceFieldsProps {
  form: UseFormReturn<DisplayEditorValues>;
  disabled: boolean;
}

const locales = [
  ["en-US", "English (US)"], ["en-GB", "English (UK)"], ["fr-FR", "French (France)"], ["es-ES", "Spanish (Spain)"],
  ["de-DE", "German (Germany)"], ["pt-PT", "Portuguese (Portugal)"], ["zh-CN", "Chinese (Simplified)"], ["ja-JP", "Japanese"],
];

export function DisplayAppearanceFields({ form, disabled }: DisplayAppearanceFieldsProps) {
  return (
    <>
      {/* Theme */}
      <Controller
        name="theme"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="Theme"
            error={form.formState.errors.theme?.message}
          >
            <Select value={field.value ?? ""} onValueChange={field.onChange} disabled={disabled}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select theme preference"
              >
                <SelectValue placeholder="Not set (default System)" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="light">Light (Pure White)</SelectItem>
                <SelectItem value="light-gray">
                  Light Gray (Soft)
                </SelectItem>
                <SelectItem value="dark">Dark</SelectItem>
                <SelectItem value="system">
                  System (follows OS preference)
                </SelectItem>
              </SelectContent>
            </Select>
          </FormField>
        )}
      />

      {/* Locale */}
      <Controller
        name="locale"
        control={form.control}
        render={({ field }) => (
          <FormField
            label="Language / Locale"
            error={form.formState.errors.locale?.message}
          >
            <Select value={isDisplaySelection(field.value) ? field.value : ""} onValueChange={field.onChange} disabled={disabled}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select language and locale"
              >
                <SelectValue placeholder="Not set (default en-US)" />
              </SelectTrigger>
              <SelectContent>
                {locales.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                {isDisplaySelection(field.value) && !locales.some(([value]) => value === field.value) &&
                  <SelectItem value={field.value}>{field.value}</SelectItem>}
              </SelectContent>
            </Select>
          </FormField>
        )}
      />
    </>
  );
}
