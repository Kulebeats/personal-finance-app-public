import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  displaySchema,
  DisplayFormData,
} from "@/features/settings/schemas/displaySchema";
import { useDisplaySettings, useUpdateDisplaySettings } from "@/hooks/use-settings";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import React, { useEffect } from "react";
import { toast } from "sonner";
import { notifyInvalidSubmit } from "@/lib/forms/notifyInvalidSubmit";
import { DisplayAppearanceFields } from "./DisplayAppearanceFields";
import { DisplayFormatFields } from "./DisplayFormatFields";

export function DisplayForm() {
  const { data: displaySettings, isLoading } = useDisplaySettings();
  const updateDisplaySettings = useUpdateDisplaySettings();

  const form = useForm<DisplayFormData>({
    resolver: zodResolver(displaySchema),
    defaultValues: {
      theme: "light-gray",
      currency: "ZMW",
      currencyPosition: "before",
      locale: "en-US",
      timezone: "Africa/Lusaka",
      numberFormat: "US",
      dateFormat: "MM/DD/YYYY",
      firstDayOfWeek: "Sunday",
      viewMode: "comfortable",
    },
  });

  const { reset } = form;

  // Populate form when data loads
  useEffect(() => {
    if (displaySettings) {
      reset({
        theme:
          (displaySettings.theme as
            | "light"
            | "dark"
            | "light-gray"
            | "system") || "light-gray",
        currency: displaySettings.currency || "ZMW",
        currencyPosition:
          (displaySettings.currencyPosition as "before" | "after") || "before",
        locale: displaySettings.locale || "en-US",
        timezone: displaySettings.timezone || "Africa/Lusaka",
        numberFormat: (displaySettings.numberFormat as "US" | "EU") || "US",
        dateFormat:
          (displaySettings.dateFormat as
            | "MM/DD/YYYY"
            | "DD/MM/YYYY"
            | "YYYY-MM-DD") || "MM/DD/YYYY",
        firstDayOfWeek:
          (displaySettings.firstDayOfWeek as "Sunday" | "Monday") || "Sunday",
        viewMode:
          (displaySettings.viewMode as "comfortable" | "compact") ||
          "comfortable",
      });
    }
  }, [displaySettings, reset]);

  const onSubmit = (data: DisplayFormData) => {
    updateDisplaySettings.mutate(data);
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <SettingsCard
      title="Display Settings"
      description="Customize how information is displayed in the app"
    >
      <form onSubmit={form.handleSubmit(onSubmit, notifyInvalidSubmit())} className="space-y-6">
        <div className="space-y-4 max-w-xl">
          <DisplayAppearanceFields form={form} />

          <DisplayFormatFields form={form} />
        </div>

        <div className="pt-4">
          <Button
            type="submit"
            className="w-full bg-rose-400 hover:bg-rose-500 text-white font-medium h-10"
            disabled={updateDisplaySettings.isPending}
            aria-label="Save display settings"
          >
            {updateDisplaySettings.isPending ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Saving...
              </>
            ) : (
              "Save Display Settings"
            )}
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}
