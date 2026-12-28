import { isCancelledError, type QueryCache, type QueryClient } from "@tanstack/react-query";
import type { DisplaySettings } from "@/hooks/use-settings";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { z } from "zod";

export const displaySettingsKey = ["displaySettings"] as const;
export const weekDays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export const displayEditorSchema = z.object({
  theme: z.enum(["light", "dark", "light-gray", "system"]).nullable(),
  locale: z.string().max(10).nullable(),
  timezone: z.string().max(100).nullable(),
  numberFormat: z.enum(["US", "EU", "IN"]).nullable(),
  dateFormat: z.string().max(20).nullable(),
  firstDayOfWeek: z.enum(weekDays).nullable(),
  viewMode: z.enum(["comfortable", "compact"]).nullable(),
});

export type DisplayEditorValues = z.infer<typeof displayEditorSchema>;
export type EditorSettings = Omit<DisplaySettings, keyof DisplayEditorValues> & DisplayEditorValues;
export type DisplayPatch = { [Field in keyof DisplayEditorValues]?: NonNullable<DisplayEditorValues[Field]> };
export const editorFields = displayEditorSchema.keyof().options;

export function isDisplaySelection(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isEditorDisplaySettings(settings: unknown, operation: OperationLifetime | null): settings is EditorSettings {
  if (!settings || typeof settings !== "object" || !("userId" in settings) ||
    typeof settings.userId !== "string" || !settings.userId.trim() || (operation && !operation.active)) return false;
  const subject = operation?.expectations?.subject;
  return (subject === undefined || settings.userId === subject) && displayEditorSchema.safeParse(settings).success;
}

const observedCaches = new WeakSet<QueryCache>();
const awaitingDisplayRead = new WeakSet<object>();

export function displayNeedsRead(client: QueryClient) {
  const entry = client.getQueryCache().find({ queryKey: displaySettingsKey, exact: true });
  return !!entry && awaitingDisplayRead.has(entry);
}

export function requireDisplayRead(client: QueryClient) {
  const entry = client.getQueryCache().find({ queryKey: displaySettingsKey, exact: true });
  if (entry) awaitingDisplayRead.add(entry);
  void client.invalidateQueries({ queryKey: displaySettingsKey, exact: true, refetchType: "none" });
}

function isDisplayQuery(key: readonly unknown[]) {
  return key.length === 1 && key[0] === displaySettingsKey[0];
}

export function subscribeDisplayRead(client: QueryClient, notify: () => void) {
  const cache = client.getQueryCache();
  if (!observedCaches.has(cache)) {
    observedCaches.add(cache);
    const entry = cache.find({ queryKey: displaySettingsKey, exact: true });
    if (entry?.state.status === "error" || (entry?.state.status === "success" &&
      !isEditorDisplaySettings(entry.state.data, captureOperationLifetime()))) awaitingDisplayRead.add(entry);

    cache.subscribe(event => {
      if (event.type !== "updated" || !isDisplayQuery(event.query.queryKey)) return;
      if (event.action.type === "error" && !isCancelledError(event.action.error)) awaitingDisplayRead.add(event.query);
      if (event.action.type === "success" && !event.action.manual) {
        if (isEditorDisplaySettings(event.query.state.data, captureOperationLifetime())) awaitingDisplayRead.delete(event.query);
        else awaitingDisplayRead.add(event.query);
      }
    });
  }
  return cache.subscribe(event => {
    if ((event.type === "updated" || event.type === "removed") && isDisplayQuery(event.query.queryKey)) notify();
  });
}

export class DisplayReadRequiredError extends Error {
  constructor() { super("Reload your display settings before trying again."); }
}

export function captureDisplaySave(
  client: QueryClient,
  initial: EditorSettings,
  operation: OperationLifetime | null,
  patch: DisplayPatch,
) {
  const edits = editorFields.filter(field => patch[field] !== undefined);
  const baseline = displayEditorSchema.parse(initial);
  let readLost = false;
  let fieldsChanged = false;
  let retired = false;
  let sent = false;
  let readAfterSend: DisplayEditorValues | undefined;
  const isSameActor = (settings: unknown): settings is EditorSettings =>
    isEditorDisplaySettings(settings, operation) && settings.userId === initial.userId;

  const dispose = client.getQueryCache().subscribe(event => {
    if ((event.type !== "updated" && event.type !== "removed") || !isDisplayQuery(event.query.queryKey)) return;
    const current = client.getQueryState(displaySettingsKey);
    if (event.type === "removed" || current?.status === "error" ||
      (current?.status === "success" && (!isSameActor(current.data) || displayNeedsRead(client)))) readLost = true;
    const settings = current?.data;
    if (isSameActor(settings)) {
      fieldsChanged ||= edits.some(field => settings[field] !== baseline[field]);
      if (sent && event.type === "updated" && event.action.type === "success" && !event.action.manual) {
        readAfterSend = displayEditorSchema.parse(settings);
      }
    }
  });

  return {
    operation, patch, edits, dispose,
    get sent() { return sent; },
    beginSend() { sent = true; readAfterSend = undefined; },
    refuseSend() { sent = false; },
    retire() { retired = true; },
    assertBeforeSend() {
      const current = client.getQueryState(displaySettingsKey);
      const settings = current?.data;
      if (retired || readLost || fieldsChanged || current?.status !== "success" || current.fetchStatus !== "idle" ||
        current.isInvalidated || !isSameActor(settings) || displayNeedsRead(client) ||
        edits.some(field => settings[field] !== baseline[field])) throw new DisplayReadRequiredError();
    },
    confirm(raw: unknown) {
      const envelope = raw as { success?: unknown; data?: { settings?: unknown } } | null;
      const settings = envelope?.data?.settings;
      if (envelope?.success !== true || !isSameActor(settings) || edits.some(field => settings[field] !== patch[field])) {
        throw new Error("The display settings response did not confirm the changes.");
      }
    },
    publish() {
      const current = client.getQueryState(displaySettingsKey);
      const settings = current?.data;
      const newerRead = readAfterSend;
      if (readLost || current?.status !== "success" || !isSameActor(settings) || displayNeedsRead(client) ||
        (newerRead && edits.some(field => newerRead[field] !== patch[field] || settings[field] !== patch[field])) ||
        edits.some(field => settings[field] !== baseline[field] && settings[field] !== patch[field])) throw new DisplayReadRequiredError();
      // The editor only owns the submitted fields. A concurrent layout read or save keeps its cache values.
      return client.setQueryData<EditorSettings>(displaySettingsKey, { ...settings, ...patch }) ?? settings;
    },
  };
}
