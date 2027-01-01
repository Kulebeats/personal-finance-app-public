import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useDisplaySettings } from "@/hooks/use-settings";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity, useHouseholdActionMutation } from "@/hooks/household-action-online";
import { apiCall } from "@/lib/api";
import { toastActionError } from "@/lib/actionErrorToast";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import {
  captureDisplaySave, displayEditorSchema, displayNeedsRead, displaySettingsKey, editorFields, isDisplaySelection, isEditorDisplaySettings,
  requireDisplayRead, subscribeDisplayRead, type DisplayEditorValues, type DisplayPatch, type EditorSettings,
} from "./display-editor-data";

type DisplaySave = ReturnType<typeof captureDisplaySave>;
type AppliedSettings = { settings: EditorSettings; operation: OperationLifetime | null };
const saveKey = ["displayEditorSave"] as const;
const subscribeOnline = (notify: () => void) => subscribeHouseholdConnectivity(notify);

export function useDisplayEditor() {
  const read = useDisplaySettings();
  const client = useQueryClient();
  const operation = captureOperationLifetime();
  const online = useSyncExternalStore(subscribeOnline, isHouseholdActionOnline, isHouseholdActionOnline);
  const subscribeRead = useCallback((notify: () => void) => subscribeDisplayRead(client, notify), [client]);
  const needsRead = useCallback(() => displayNeedsRead(client), [client]);
  const blocked = useSyncExternalStore(subscribeRead, needsRead, needsRead);
  const active = useRef<DisplaySave | null>(null);
  const mounted = useRef(false);
  const [applied, setApplied] = useState<AppliedSettings | null>(null);
  const form = useForm<DisplayEditorValues>({ resolver: zodResolver(displayEditorSchema) });
  const { reset, formState: { dirtyFields, isSubmitting } } = form;
  const values = form.watch();
  const data: unknown = read.data;
  const settings = read.isSuccess && !read.isPlaceholderData && !blocked && isEditorDisplaySettings(data, operation) ? data : undefined;
  const hasEdits = !!settings && editorFields.some(field => dirtyFields[field] && isDisplaySelection(values[field]) && values[field] !== settings[field]);
  const sameActor = !!settings && !!applied && applied.operation === operation && applied.settings.userId === settings.userId;
  const saving = useIsMutating({ mutationKey: saveKey, exact: true }) > 0;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.retire();
    };
  }, []);

  useEffect(() => {
    if (!settings || (sameActor && applied?.settings === settings)) return;
    // Same-actor refreshes keep fields registered so a choice before the next render still reaches the form.
    reset(displayEditorSchema.parse(settings), { keepDirtyValues: sameActor });
    setApplied({ settings, operation });
  }, [applied, operation, reset, sameActor, settings]);

  const mutation = useHouseholdActionMutation<EditorSettings, DisplaySave>({
    mutationKey: saveKey,
    meta: { suppressErrorToast: true },
    mutationFn: async (intent, admission) => {
      try {
        intent.assertBeforeSend();
        const response = await apiCall<unknown>("/settings/display", { method: "PUT", body: JSON.stringify(intent.patch) },
          true, false, intent.operation, phase => {
            if (phase === "refused") intent.refuseSend();
            admission.assertBeforeSend();
            intent.assertBeforeSend();
            if (phase === "send") intent.beginSend();
          });
        intent.confirm(response);
        if (captureOperationLifetime() !== intent.operation) throw new StaleOperationError();
        await client.cancelQueries({ queryKey: displaySettingsKey, exact: true });
        if (captureOperationLifetime() !== intent.operation) throw new StaleOperationError();
        return intent.publish();
      } catch (error) {
        if (intent.sent && captureOperationLifetime() === intent.operation) {
          await client.cancelQueries({ queryKey: displaySettingsKey, exact: true });
          if (captureOperationLifetime() === intent.operation) requireDisplayRead(client);
        }
        throw error;
      }
    },
  });

  const submit = async (values: DisplayEditorValues) => {
    if (!mounted.current || !sameActor || captureOperationLifetime() !== operation || !isHouseholdActionOnline() ||
      active.current || client.isMutating({ mutationKey: saveKey, exact: true }) > 0 || displayNeedsRead(client)) return;
    const current = client.getQueryState(displaySettingsKey);
    if (current?.status !== "success" || current.fetchStatus !== "idle" || current.isInvalidated ||
      current.data !== applied?.settings || !isEditorDisplaySettings(current.data, operation)) return;
    const baseline = current.data;
    const patch: DisplayPatch = {};
    for (const field of editorFields) {
      const value = values[field];
      if (form.getFieldState(field).isDirty && isDisplaySelection(value) && value !== baseline[field]) Object.assign(patch, { [field]: value });
    }
    if (!Object.keys(patch).length) return;

    const intent = captureDisplaySave(client, baseline, operation, patch);
    active.current = intent;
    const canNotify = () => mounted.current && captureOperationLifetime() === operation && (!operation || operation.active) &&
      client.getQueryData<EditorSettings>(displaySettingsKey)?.userId === baseline.userId;
    try {
      await mutation.mutateAsync(intent);
      const latest = client.getQueryState(displaySettingsKey);
      const saved = latest?.data;
      if (!canNotify() || latest?.status !== "success" || displayNeedsRead(client) || !isEditorDisplaySettings(saved, operation) ||
        intent.edits.some(field => saved[field] !== patch[field])) return;
      reset(displayEditorSchema.parse(saved));
      setApplied({ settings: saved, operation });
      toast.success("Display settings updated successfully");
    } catch (error) {
      if (canNotify()) toastActionError("Failed to update display settings", error,
        intent.sent ? "Reload your display settings to check the result before saving again." : "Review your display settings and try again.");
    } finally {
      intent.dispose();
      active.current = null;
    }
  };

  const paused = !online || read.fetchStatus === "paused";
  const failed = blocked || read.isError || (read.isSuccess && !settings);
  return {
    form, submit, paused, failed,
    ready: !paused && sameActor,
    saving: saving || isSubmitting,
    refreshing: read.fetchStatus === "fetching",
    hasEdits,
    canSave: hasEdits && sameActor && settings === applied?.settings && read.fetchStatus === "idle",
    retry() { if (isHouseholdActionOnline()) void read.refetch({ cancelRefetch: false }); },
  };
}
