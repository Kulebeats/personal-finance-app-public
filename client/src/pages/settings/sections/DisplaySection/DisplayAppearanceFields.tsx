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

/**
 * DisplayAppearanceFields - Extracted from DisplayForm (Rule 2 LOC)
 * Theme and locale selects. Money follows the household's currency, set under Household.
 */
interface DisplayAppearanceFieldsProps {
  form: UseFormReturn<DisplayFormData>;
}

export function DisplayAppearanceFields({ form }: DisplayAppearanceFieldsProps) {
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
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select theme preference"
              >
                <SelectValue placeholder="Select theme..." />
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
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                className="bg-card dark:bg-slate-800"
                aria-label="Select language and locale"
              >
                <SelectValue placeholder="Select locale..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="en-US">English (US)</SelectItem>
                <SelectItem value="en-GB">English (UK)</SelectItem>
                <SelectItem value="fr-FR">French (France)</SelectItem>
                <SelectItem value="es-ES">Spanish (Spain)</SelectItem>
                <SelectItem value="de-DE">German (Germany)</SelectItem>
                <SelectItem value="pt-PT">Portuguese (Portugal)</SelectItem>
                <SelectItem value="zh-CN">Chinese (Simplified)</SelectItem>
                <SelectItem value="ja-JP">Japanese</SelectItem>
              </SelectContent>
            </Select>
          </FormField>
        )}
      />
    </>
  );
}
