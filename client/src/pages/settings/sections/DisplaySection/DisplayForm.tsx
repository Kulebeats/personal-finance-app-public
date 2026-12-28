import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import { notifyInvalidSubmit } from "@/lib/forms/notifyInvalidSubmit";
import { DisplayAppearanceFields } from "./DisplayAppearanceFields";
import { DisplayFormatFields } from "./DisplayFormatFields";
import { useDisplayEditor } from "./useDisplayEditor";

export function DisplayForm() {
  const { form, submit, paused, failed, ready, saving, refreshing, hasEdits, canSave, retry } = useDisplayEditor();

  return (
    <SettingsCard
      title="Display Settings"
      description="Customize how information is displayed in the app"
    >
      {ready ? (
        <form onSubmit={form.handleSubmit(submit, notifyInvalidSubmit())} className="space-y-6">
          {refreshing && <p role="status" className="text-sm text-muted-foreground">Refreshing display settings before saving.</p>}
          <fieldset disabled={saving} className="m-0 min-w-0 space-y-4 max-w-xl border-0 p-0">
            <DisplayAppearanceFields form={form} disabled={saving} />
            <DisplayFormatFields form={form} disabled={saving} />
          </fieldset>

          <div className="pt-4">
            {!hasEdits && !saving && !refreshing && <p className="mb-2 text-sm text-muted-foreground">No unsaved changes.</p>}
            <Button
              type="submit"
              className="w-full bg-rose-400 hover:bg-rose-500 text-white font-medium h-10"
              disabled={!canSave || saving}
              aria-label="Save display settings"
            >
              {saving ? (
                <>
                  <Loader2 aria-hidden="true" className="w-4 h-4 mr-2 animate-spin" />
                  Saving...
                </>
              ) : (
                "Save Display Settings"
              )}
            </Button>
          </div>
        </form>
      ) : failed && !paused ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">Display settings could not be verified.</p>
          <Button type="button" variant="outline" onClick={retry} disabled={refreshing}>
            {refreshing ? "Retrying…" : "Retry loading display settings"}
          </Button>
        </div>
      ) : (
        <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          {!paused && <Loader2 aria-hidden="true" className="w-6 h-6 animate-spin" />}
          {paused ? "Waiting for a connection to load display settings." : "Loading display settings."}
        </div>
      )}
    </SettingsCard>
  );
}
