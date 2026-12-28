import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient, type MutateOptions, type QueryClient, type UseMutationResult } from "@tanstack/react-query";
import { toast } from "sonner";
import { userPreferencesEnvelopeSchema, userPreferencesPatchSchema, type UserPreferencesResponse, type UserPreferencesPatch } from "@shared/user-preferences";
import { apiCall } from "@/lib/api";
import { toastActionError } from "@/lib/actionErrorToast";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import { throwIfResNotOk } from "@/lib/queryClient";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "./household-action-online";

export type UserPreferences = UserPreferencesResponse;
export type UpdateUserPreferencesData = UserPreferencesPatch;
export type UpdatePersonalPreference = <K extends keyof UserPreferencesPatch>(key: K, value: UserPreferencesResponse[K]) => void;

const preferencesPath = "/settings/user-preferences";
const preferencesKey = ["userPreferences"] as const;
const preferencesFilter = { queryKey: preferencesKey, exact: true } as const;
const readbacks = new WeakMap<QueryClient, { pending: boolean }>();

class UnconfirmedPreferenceSave extends Error {
  readonly code = "PREFERENCES_UNCONFIRMED";

  constructor(message = "Could not confirm the personal preference save. Check the latest settings before trying again.") {
    super(message);
  }
}

class PreferencesReadRefused extends Error {
  constructor() {
    super("Reload your current personal preferences before saving again.");
  }
}

type PreferenceAttempt = {
  patch: UpdateUserPreferencesData;
  operation: OperationLifetime | null;
  assertAuthority: () => void;
  assertBeforeSend: () => void;
};
type SaveCallbacks = MutateOptions<UserPreferences, Error, UpdateUserPreferencesData>;
type ReadError = Error & { status?: number; code?: string; authorityWithheld?: boolean };

const isCurrent = (operation: OperationLifetime | null) =>
  operation === captureOperationLifetime() && operation?.active !== false;

function assertCurrent(operation: OperationLifetime | null) {
  if (!isCurrent(operation)) throw new StaleOperationError();
}

function personalPreferencesResponse(value: unknown, operation: OperationLifetime | null): UserPreferences {
  assertCurrent(operation);
  const parsed = userPreferencesEnvelopeSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("Invalid personal preferences response. Please retry.");
  }
  if (operation?.expectations && parsed.data.data.preferences.userId !== operation.expectations.subject) {
    throw Object.assign(new Error("Invalid personal preferences response. Please retry."), { authorityWithheld: true });
  }
  return parsed.data.data.preferences;
}

function readWasRefused(error: unknown): boolean {
  const failure = error as ReadError | null | undefined;
  return failure?.authorityWithheld === true || failure?.status === 401 ||
    failure?.status === 403 || failure?.status === 404 || failure?.code === "SESSION_CONTEXT_CHANGED";
}

async function checkPreferencesResponse(response: Response) {
  try {
    await throwIfResNotOk(response);
  } catch (error) {
    if (error instanceof Error && (error as ReadError).status === response.status) throw error;
    // Reading an error body can fail even after the server refused the GET.
    throw Object.assign(new Error("Could not load personal preferences.", { cause: error }), { status: response.status });
  }
}

function preferencesOptions(operation: OperationLifetime | null, readback = false) {
  return queryOptions({
    queryKey: preferencesKey,
    queryFn: async (context) => {
      assertCurrent(operation);
      // The readback belongs to the shared cache and can finish without a mounted form.
      const signal = readback ? undefined : context.signal;
      const previous = context.client.getQueryState(preferencesKey)?.error;
      try {
        const response = await protectedFetch(`/api${preferencesPath}`, { credentials: "include", signal }, operation);
        await checkPreferencesResponse(response);
        return personalPreferencesResponse(await response.json(), operation);
      } catch (error) {
        assertCurrent(operation);
        if (readWasRefused(previous) && !readWasRefused(error)) {
          throw Object.assign(new Error("Could not load personal preferences.", { cause: error }), {
            authorityWithheld: true, status: (error as ReadError | null)?.status,
          });
        }
        throw error;
      }
    },
    retry: false,
  });
}

function acknowledges(patch: UpdateUserPreferencesData, preferences: UserPreferences) {
  return (Object.keys(patch) as Array<keyof UpdateUserPreferencesData>)
    .every(field => preferences[field] === patch[field]);
}

async function recheckPreferences(client: QueryClient, operation: OperationLifetime | null) {
  // Retire any existing queued save before withdrawing the cached preferences.
  const readback = { pending: true };
  readbacks.set(client, readback);
  try {
    await client.cancelQueries(preferencesFilter);
    assertCurrent(operation);
    client.getQueryCache().find(preferencesFilter)?.reset();
    void client.fetchQuery(preferencesOptions(operation, true))
      .catch(() => { /* The preferences query reports read failures. */ })
      .finally(() => { readback.pending = false; });
  } catch (error) {
    readback.pending = false;
    throw error;
  }
}

async function updateUserPreferences(client: QueryClient, attempt: PreferenceAttempt) {
  const { operation, assertBeforeSend, assertAuthority } = attempt;
  assertBeforeSend();
  const patch = userPreferencesPatchSchema.parse(attempt.patch);
  await client.cancelQueries(preferencesFilter);
  assertBeforeSend();

  // A newer server read can supersede the receipt of the PUT.
  const read: { dispatched: boolean; latest?: UserPreferences } = { dispatched: false };
  const unsubscribe = client.getQueryCache().subscribe(event => {
    const key = event.query.queryKey;
    if (read.dispatched && key.length === 1 && key[0] === preferencesKey[0] &&
        event.type === "updated" && event.action.type === "success" && !event.action.manual) {
      read.latest = client.getQueryData<UserPreferences>(preferencesKey);
    }
  });
  let received = false;
  try {
    const raw = await apiCall<unknown>(preferencesPath, { method: "PUT", body: JSON.stringify(patch) },
      true, false, operation, phase => {
        if (phase === "refused") read.dispatched = false;
        assertBeforeSend();
        read.dispatched = phase === "send";
        read.latest = undefined;
      });
    received = true;
    assertAuthority();
    const acknowledged = personalPreferencesResponse(raw, operation);
    if (!acknowledges(patch, acknowledged)) {
      throw new Error("Personal preference changes were not acknowledged. Please retry.");
    }

    // A read that started while the PUT was pending can still hold its old snapshot.
    await client.cancelQueries(preferencesFilter);
    assertCurrent(operation);
    assertAuthority();
    const state = client.getQueryState(preferencesKey);
    if (state?.status === "error" || state?.isInvalidated) throw new UnconfirmedPreferenceSave();
    const later = read.latest;
    if (later && (later.userId !== acknowledged.userId || !acknowledges(patch, later))) {
      throw new UnconfirmedPreferenceSave("Personal preferences changed while saving. Check the latest settings before trying again.");
    }
    const confirmed = later ?? acknowledged;
    client.setQueryData(preferencesKey, confirmed);
    return confirmed;
  } catch (error) {
    assertCurrent(operation);
    assertAuthority();
    const status = (error as { status?: number } | null)?.status;
    const ambiguous = read.dispatched && (received || status === undefined || status === 408 || status >= 500);
    if (!(error instanceof UnconfirmedPreferenceSave) && !ambiguous) throw error;
    const unconfirmed = error instanceof UnconfirmedPreferenceSave ? error
      : new UnconfirmedPreferenceSave(received && error instanceof Error ? error.message : undefined);
    await recheckPreferences(client, operation);
    throw unconfirmed;
  } finally {
    unsubscribe();
  }
}

export function useUserPreferences() {
  const { current: operation } = useRef(captureOperationLifetime());
  return useQuery(preferencesOptions(operation));
}

export function useUpdateUserPreferences() {
  const client = useQueryClient();
  const { current: operation } = useRef(captureOperationLifetime());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const mutation = useMutation<UserPreferences, Error, PreferenceAttempt>({
    scope: { id: "personal-user-preferences" },
    networkMode: "always",
    retry: false,
    meta: { suppressErrorToast: true },
    mutationFn: attempt => updateUserPreferences(client, attempt),
    onSuccess: (_data, attempt) => {
      if (isCurrent(attempt.operation)) toast.success("Preferences updated successfully");
    },
    onError: (error, attempt) => {
      if (isCurrent(attempt.operation) && !(error instanceof StaleOperationError)) {
        toastActionError("Failed to update preferences", error);
      }
    },
  });
  const { mutateAsync: execute } = mutation;

  const mutateAsync = async (patch: UpdateUserPreferencesData, callbacks?: SaveCallbacks) => {
    let disconnected = false;
    let refused = false;
    const admittedReadback = readbacks.get(client);
    const assertAuthority = () => {
      const state = client.getQueryState(preferencesKey);
      if (refused || readWasRefused(state?.error)) throw new PreferencesReadRefused();
    };
    const assertBeforeSend = () => {
      assertCurrent(operation);
      if (!mounted.current) throw new StaleOperationError();
      assertAuthority();
      if (disconnected || !isHouseholdActionOnline()) {
        throw new Error("Saving personal preferences requires an internet connection. Reconnect and try again.");
      }
      if (readbacks.get(client) !== admittedReadback || admittedReadback?.pending ||
          (admittedReadback && client.getQueryState(preferencesKey)?.status !== "success")) {
        throw new Error("Load the current personal preferences before saving again.");
      }
    };
    assertBeforeSend();
    // Observe disconnects throughout the mutation scope wait and any CSRF retry.
    const unsubscribe = subscribeHouseholdConnectivity(online => { if (!online) disconnected = true; });
    const unsubscribeAuthority = client.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey.length === 1 && query.queryKey[0] === preferencesKey[0] && readWasRefused(query.state.error)) {
        refused = true;
      }
    });
    try {
      return await execute({ patch: { ...patch }, operation, assertAuthority, assertBeforeSend }, callbacks && {
        onSuccess: (data, attempt, ...rest) => {
          if (isCurrent(operation)) callbacks.onSuccess?.(data, attempt.patch, ...rest);
        },
        onError: (error, attempt, ...rest) => {
          if (isCurrent(operation) && !(error instanceof StaleOperationError)) callbacks.onError?.(error, attempt.patch, ...rest);
        },
        onSettled: (data, error, attempt, ...rest) => {
          if (isCurrent(operation) && !(error instanceof StaleOperationError)) callbacks.onSettled?.(data, error, attempt.patch, ...rest);
        },
      });
    } finally {
      unsubscribe();
      unsubscribeAuthority();
    }
  };
  const mutate = (patch: UpdateUserPreferencesData, callbacks?: SaveCallbacks) => {
    void mutateAsync(patch, callbacks).catch(() => { /* Mutation errors are reported by the hook. */ });
  };
  return { ...mutation, variables: mutation.variables?.patch, mutate, mutateAsync, online } as
    UseMutationResult<UserPreferences, Error, UpdateUserPreferencesData> & { online: boolean };
}
