import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/contexts/SessionContext";
import { useUserPreferences, useUpdateUserPreferences } from "@/hooks/use-settings";
import { isHouseholdActionOnline } from "@/hooks/household-action-online";
import { userErrorMessage } from "@/lib/errorCopy";
import { captureOperationLifetime, subscribeOperationLifetimeRetirement } from "@/lib/operation-lifetime";
import type { UserPreferencesResponse } from "@shared/user-preferences";

type SavedFilter = UserPreferencesResponse["defaultAccountFilter"];
type OwnerChoice = { userId: string; owner: string | null };
const preferencesKey = ["userPreferences"] as const;
const offlineSave = "Your account filter is selected here. Retry when you’re online to save it.";
const unverifiedSave = "Your account filter is selected here. Reload the saved filter before saving it.";

function definitivelyUnavailable(error: Error | null | undefined): boolean {
  if (!error) return false;
  const { status, authorityWithheld } = error as Error & { status?: number; authorityWithheld?: boolean };
  if (authorityWithheld) return true;
  if (typeof status === "number") return status !== 408 && status !== 429 && status < 500;
  return !(error instanceof TypeError);
}

export function useAccountOwnerPreference() {
  const query = useUserPreferences();
  const queryClient = useQueryClient();
  const session = useSession();
  const currentUserId = session.status && "subject" in session.status ? session.status.subject.id : undefined;
  const { mutateAsync, online } = useUpdateUserPreferences();
  const operation = useRef(captureOperationLifetime());
  const mounted = useRef(false);
  const subject = useRef(currentUserId);
  const sequence = useRef(0);
  const outstanding = useRef(0);
  const retryFilter = useRef<SavedFilter>();
  const [selected, setSelected] = useState<OwnerChoice | null>(null);
  const [restored, setRestored] = useState<OwnerChoice | null>(null);
  const [filterSaving, setFilterSaving] = useState(false);
  const [filterSaveError, setFilterSaveError] = useState<string | null>(null);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => { if (currentUserId && !subject.current) subject.current = currentUserId; }, [currentUserId]);
  const isCurrent = () => operation.current === captureOperationLifetime() && operation.current?.active !== false;
  const currentSession = useSyncExternalStore(subscribeOperationLifetimeRetirement, isCurrent, isCurrent);
  const expectedSubject = operation.current?.expectations?.subject ?? subject.current;
  const identityMatches = !!currentUserId && (!expectedSubject || currentUserId === expectedSubject);
  const active = () => mounted.current && isCurrent() && identityMatches && !session.loading && !session.error;
  const connected = () => online !== false && isHouseholdActionOnline();
  const mismatchedRead = !!query.data && !!currentUserId && query.data.userId !== currentUserId;
  const identityError = !session.loading && (!currentSession || !identityMatches || mismatchedRead)
    ? new Error("Session identity is unavailable. Please retry.") : null;
  const saved = query.isSuccess && !mismatchedRead ? query.data.defaultAccountFilter : undefined;
  const savedOwner = saved === "shared" ? null : saved === "mine" ? currentUserId ?? "all" : "all";
  useLayoutEffect(() => {
    if (currentSession && identityMatches && !session.loading && !session.error && currentUserId && saved !== undefined) {
      setRestored(previous => previous?.userId === currentUserId && previous.owner === savedOwner
        ? previous : { userId: currentUserId, owner: savedOwner });
    }
  }, [currentSession, currentUserId, identityMatches, saved, savedOwner, session.error, session.loading]);
  useLayoutEffect(() => queryClient.getQueryCache().subscribe(event => {
    const [key] = event.query.queryKey;
    if (key !== preferencesKey[0] || event.query.queryKey.length !== 1 || event.type !== "updated" ||
        event.action.type !== "error" || !definitivelyUnavailable(event.query.state.error)) return;
    ++sequence.current;
    retryFilter.current = undefined;
    setSelected(null);
    setRestored(null);
    setFilterSaving(false);
    setFilterSaveError(null);
  }), [queryClient]);

  const refused = definitivelyUnavailable(query.error);
  const choice = currentUserId && (selected?.userId === currentUserId ? selected
    : saved !== undefined ? { userId: currentUserId, owner: savedOwner }
      : restored?.userId === currentUserId ? restored : undefined);
  const ownerPreferencesReady = !!choice && !refused && currentSession && !session.loading &&
    !session.error && !identityError;
  const pausedRead = !query.data && (online === false || query.fetchStatus === "paused");
  const ownerPreferencesError = ownerPreferencesReady ? null : session.error || identityError || query.error ||
    (pausedRead ? new TypeError("Account filter read is waiting for a connection.") : null);
  const ownerUserId = ownerPreferencesReady && choice ? choice.owner : "all";
  const confirmedFilter = () => {
    const state = queryClient.getQueryState<UserPreferencesResponse>(preferencesKey);
    return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated &&
      state.data?.userId === currentUserId ? state.data?.defaultAccountFilter : undefined;
  };
  const canRetryOwnerFilter = !!retryFilter.current && !filterSaving && ownerPreferencesReady &&
    online !== false && confirmedFilter() !== undefined;
  const filterReadError = ownerPreferencesReady && query.error
    ? "Could not load the saved account filter. Your current filter still applies here." : null;
  const filterReadPending = ownerPreferencesReady && !query.error && (!query.data || query.fetchStatus === "paused");

  const persist = async (filter: SavedFilter, started: number) => {
    if (!active()) return;
    retryFilter.current = filter;
    if (!connected()) {
      setFilterSaving(false);
      setFilterSaveError(offlineSave);
      return;
    }
    if (confirmedFilter() === undefined) {
      setFilterSaving(false);
      setFilterSaveError(unverifiedSave);
      return;
    }
    outstanding.current += 1;
    setFilterSaving(true); setFilterSaveError(null);
    try {
      await mutateAsync({ defaultAccountFilter: filter });
      if (active() && started === sequence.current) setFilterSaveError(null);
    } catch (error) {
      if (active() && started === sequence.current) {
        const code = (error as { code?: string } | null)?.code;
        setFilterSaveError(code === "PREFERENCES_UNCONFIRMED"
          ? "Could not confirm the saved account filter. Check the current filter before retrying."
          : userErrorMessage(error, "Unable to save the account filter. Please retry."));
      }
    } finally {
      outstanding.current -= 1;
      if (active() && started === sequence.current) setFilterSaving(false);
    }
  };
  const setOwnerUserId = (owner: string | null) => {
    const current = queryClient.getQueryState<UserPreferencesResponse>(preferencesKey);
    if (!ownerPreferencesReady || !currentUserId || !active() || definitivelyUnavailable(current?.error) ||
        (current?.data && current.data.userId !== currentUserId)) return;
    const started = ++sequence.current;
    setSelected({ owner, userId: currentUserId });
    setFilterSaveError(null);
    const filter = owner === "all" ? "all" : owner === null ? "shared" : owner === currentUserId ? "mine" : undefined;
    if (!filter || (filter === confirmedFilter() && outstanding.current === 0 && !filterSaveError)) {
      retryFilter.current = undefined;
      setFilterSaving(false);
      return;
    }
    void persist(filter, started);
  };
  return {
    ownerUserId, setOwnerUserId, currentUserId, ownerPreferencesReady, ownerPreferencesError,
    ownerPreferencesLoading: !ownerPreferencesError && !ownerPreferencesReady,
    canRetryOwnerPreferences: online !== false && query.fetchStatus === "idle",
    filterReadError, filterReadPending,
    retryOwnerPreferences: async () => {
      if (!connected() || !mounted.current) return;
      if (!currentUserId || !currentSession || session.error) await session.refresh();
      else if (active()) await query.refetch({ cancelRefetch: false });
    },
    filterSaving, filterSaveError, canRetryOwnerFilter,
    retryOwnerFilter: async () => {
      const filter = retryFilter.current;
      if (!filter || outstanding.current > 0 || !active() || !connected() || confirmedFilter() === undefined) return;
      await persist(filter, ++sequence.current);
    },
    resetOwnerFilter: () => setOwnerUserId("all"),
    temporaryOwnerFilter: ownerUserId !== null && ownerUserId !== "all" && ownerUserId !== currentUserId,
  };
}
