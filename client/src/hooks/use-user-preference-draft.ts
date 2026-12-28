import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { assertOperationLifetime, captureOperationLifetime } from "@/lib/operation-lifetime";
import { userErrorMessage } from "@/lib/errorCopy";
import { isHouseholdActionOnline } from "./household-action-online";
import { useUserPreferences, useUpdateUserPreferences, type UpdatePersonalPreference, type UpdateUserPreferencesData } from "./use-settings";

const preferencesKey = ["userPreferences"] as const;

/** Personal field intent survives refetches, failed saves, and newer edits. */
export function useUserPreferenceDraft() {
  const query = useUserPreferences();
  const queryClient = useQueryClient();
  const { mutateAsync, online } = useUpdateUserPreferences();
  const [draft, setDraft] = useState<UpdateUserPreferencesData>({});
  const draftRef = useRef(draft);
  const pendingRef = useRef(false);
  const failed = useRef(false);
  const mounted = useRef(true);
  const operation = useRef(captureOperationLifetime());
  const [pending, setPending] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const hasChanges = Object.keys(draft).length > 0;
  const canSave = online !== false && query.isSuccess && query.fetchStatus === "idle" &&
    !queryClient.getQueryState(preferencesKey)?.isInvalidated;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const active = () => {
    try { assertOperationLifetime(operation.current); return mounted.current; } catch { return false; }
  };
  const update: UpdatePersonalPreference = (key, value) => {
    if (!query.data || !active()) return;
    const next = { ...draftRef.current };
    if (!pendingRef.current && !failed.current && value === query.data[key]) delete next[key];
    else next[key] = value;
    draftRef.current = next;
    setDraft(next);
  };
  const save = async () => {
    if (!canSave || !isHouseholdActionOnline() || pendingRef.current || !Object.keys(draftRef.current).length || !active()) return;
    const current = queryClient.getQueryState(preferencesKey);
    if (!current || current.status !== "success" || current.isInvalidated || current.fetchStatus !== "idle") return;
    const submitted = { ...draftRef.current };
    pendingRef.current = true;
    setPending(true); setSaveError(null);
    try {
      await mutateAsync(submitted);
      if (!active()) return;
      const remaining = { ...draftRef.current };
      for (const key of Object.keys(submitted) as Array<keyof UpdateUserPreferencesData>) {
        if (remaining[key] === submitted[key]) delete remaining[key];
      }
      draftRef.current = remaining;
      setDraft(remaining);
      failed.current = false;
    } catch (error) {
      if (!active()) return;
      failed.current = true;
      const code = (error as { code?: string } | null)?.code;
      setSaveError(code === "PREFERENCES_UNCONFIRMED"
        ? "Could not confirm whether your preferences were saved. Your edits are kept as a draft."
        : userErrorMessage(error, "Personal preferences could not be saved. Please retry."));
    } finally {
      if (active()) { pendingRef.current = false; setPending(false); }
    }
  };
  // Keep the draft through an unavailable read, then lay it over the next confirmed preferences.
  const data = query.data ? { ...query.data, ...draft } : undefined;
  return { ...query, data, update, save, pending, saveError, hasChanges, canSave, online };
}
