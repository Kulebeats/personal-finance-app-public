import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiError } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { assertOperationLifetime, captureOperationLifetime } from "@/lib/operation-lifetime";
import { HouseholdActionOfflineError } from "./household-action-online";

export function reportPreferenceActionError(error: unknown, action: "save" | "reset" | "change" = "change"): string {
  if (error instanceof HouseholdActionOfflineError) return "Check your connection, then try again.";

  const subject = action === "change" ? "your report change" : `the dashboard ${action}`;
  const preferences = action === "change" ? "the current report preferences" : "the current layout";
  const unconfirmed = `We couldn't confirm ${subject}.`;
  const fallback = `${unconfirmed} Check ${preferences} before retrying.`;

  if (error instanceof TypeError) {
    return `${unconfirmed} Check your connection and ${preferences} before retrying.`;
  }
  if (error instanceof Error) {
    const { status, code } = error as ApiError;
    if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
      return userErrorMessage(error, fallback);
    }
    // The existing widget hooks use plain errors for these pre-submit checks.
    if (status === undefined && code === undefined) {
      if (error.message === "Maximum 10 custom charts allowed") {
        return "You can save up to 10 custom charts. Delete a chart before adding another.";
      }
      if (error.message === "Widget preferences are not loaded. Please retry." ||
          error.message === "Widget preferences are unavailable. Please reload.") {
        return "Load the current report preferences before trying again.";
      }
    }
  }
  return fallback;
}

/** Keep a report dialog's draft until acknowledgement, within its originating session. */
export function useReportPreferenceAction(open = true) {
  const operation = useRef(captureOperationLifetime());
  const generation = useRef(0);
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    generation.current += 1;
    pendingRef.current = false;
    setPending(false);
    setError(null);
    return () => { generation.current += 1; };
  }, [open]);
  const run = useCallback(async (action: () => Promise<unknown>, acknowledged?: () => void) => {
    if (pendingRef.current) return;
    const started = generation.current;
    const active = () => {
      if (generation.current !== started) return false;
      try { assertOperationLifetime(operation.current); return true; } catch { return false; }
    };
    if (!active()) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      await action();
      if (active()) acknowledged?.();
    } catch (failure) {
      if (active()) setError(reportPreferenceActionError(failure));
    } finally {
      if (active()) { pendingRef.current = false; setPending(false); }
    }
  }, []);
  return { run, pending, error };
}
