/**
 * AH-08 (d): the client caller of POST /api/settings/account/delete (DPA right
 * to erasure). The route needs a DESTRUCTIVE step-up; apiCall answers its
 * 401 STEP_UP_REQUIRED by opening the step-up dialog and retrying once. The
 * body carries the current password, which the controller checks again. On
 * success the server has already ended the session, so the app drops its
 * session state and leaves for the sign-in page.
 */
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiCall, type ApiError } from "@/lib/api";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { invalidateSession } from "@/lib/session";

export const ERASURE_REDIRECT = "/login";
const ERASURE_MUTATION_KEY = ["accountErasure"] as const;
const ERASURE_CANCELLED_BEFORE_DISPATCH = new Error("Account erasure cancelled before dispatch");
const ERASURE_PREPARATION_FAILED = new Error("Account erasure could not be prepared for dispatch");
const ERASURE_RETRY_INTERRUPTED = new Error("Account erasure retry interrupted before dispatch");
const PROVEN_REFUSALS = new Set([
  "BAD_REQUEST", "INVALID_INPUT", "INVALID_JSON", "VALIDATION_ERROR", "CSRF_INVALID", "STEP_UP_REQUIRED",
  "UNAUTHORIZED", "FORBIDDEN", "EMAIL_VERIFICATION_REQUIRED", "MFA_ENROLMENT_REQUIRED",
  "HOUSEHOLD_NOT_FOUND", "NOT_FOUND", "CONFLICT", "RATE_LIMITED", "INVALID_CREDENTIALS", "SESSION_CONTEXT_CHANGED",
]);

type ErasureSnapshot = Readonly<{ status: "idle" | "pending" | "unconfirmed" }>;
const IDLE: ErasureSnapshot = { status: "idle" };

function createErasureStore() {
  let snapshot = IDLE;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(next: ErasureSnapshot) {
      snapshot = next;
      listeners.forEach(listener => listener());
    },
  };
}

// The dialog can unmount and discard its mutation cache entry while the request is pending.
const erasureStores = new WeakMap<QueryClient, ReturnType<typeof createErasureStore>>();

function getErasureStore(client: QueryClient) {
  let store = erasureStores.get(client);
  if (!store) {
    store = createErasureStore();
    erasureStores.set(client, store);
  }
  return store;
}

export class AccountErasureOfflineError extends Error {
  constructor() { super("Account erasure requires an internet connection"); }
}

export function getAccountErasureRefusalCode(error: unknown): string | undefined {
  if (error === ERASURE_PREPARATION_FAILED) return "ERASURE_PREPARATION_FAILED";
  if (error === ERASURE_RETRY_INTERRUPTED) return "ERASURE_RETRY_INTERRUPTED";
  if (!(error instanceof Error)) return undefined;
  const { code, status } = error as ApiError;
  if (status !== undefined && status >= 500) return undefined;
  return code && PROVEN_REFUSALS.has(code) ? code : undefined;
}

export function isAccountErasureOnline(): boolean {
  return onlineManager.isOnline() && globalThis.navigator?.onLine !== false;
}

function subscribeToErasureConnection(notify: (online: boolean) => void) {
  const online = () => notify(true);
  const offline = () => notify(false);
  const unsubscribe = onlineManager.subscribe(notify);
  window.addEventListener("online", online);
  window.addEventListener("offline", offline);
  return () => {
    unsubscribe();
    window.removeEventListener("online", online);
    window.removeEventListener("offline", offline);
  };
}

export function useAccountErasureOnline(): boolean {
  return useSyncExternalStore(subscribeToErasureConnection, isAccountErasureOnline, () => false);
}

function leaveForSignIn(): void {
  invalidateSession();
  globalThis.location.assign(ERASURE_REDIRECT);
}

type ErasureAttempt = {
  operation: OperationLifetime | null;
  password: string | null;
  disconnected: boolean;
  cancelled: boolean;
  post: "unsent" | "outstanding" | "refused" | "confirmed";
};

function isOriginalOperation(attempt: ErasureAttempt): boolean {
  return attempt.operation === captureOperationLifetime() && attempt.operation?.active !== false;
}

function checkErasureDispatch(attempt: ErasureAttempt): void {
  const retrying = attempt.post === "refused";
  if (attempt.cancelled || !isOriginalOperation(attempt)) {
    throw retrying ? ERASURE_RETRY_INTERRUPTED : ERASURE_CANCELLED_BEFORE_DISPATCH;
  }
  if (attempt.disconnected || !isAccountErasureOnline()) {
    throw retrying ? ERASURE_RETRY_INTERRUPTED : new AccountErasureOfflineError();
  }
}

export function useAccountErasure(onErased: () => void = leaveForSignIn) {
  const queryClient = useQueryClient();
  const store = getErasureStore(queryClient);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, () => IDLE);
  const activeAttempt = useRef<ErasureAttempt | null>(null);
  const cancelDispatch = useCallback(() => {
    const attempt = activeAttempt.current;
    if (!attempt) return;
    attempt.password = null;
    attempt.cancelled = true;
  }, []);
  useLayoutEffect(() => cancelDispatch, [cancelDispatch]);
  const { mutateAsync, error, isError, isSuccess, reset } = useMutation({
    mutationKey: ERASURE_MUTATION_KEY,
    meta: { suppressErrorToast: true },
    // Run the guard immediately even if connectivity drops after admission.
    networkMode: "always",
    retry: false,
    mutationFn: async () => {
      const attempt = activeAttempt.current;
      if (!attempt || attempt.password === null) throw ERASURE_CANCELLED_BEFORE_DISPATCH;
      const { password } = attempt;
      attempt.password = null;
      checkErasureDispatch(attempt);
      try {
        const response = await apiCall<{ success: true }>("/settings/account/delete",
          { method: "POST", body: JSON.stringify({ password }) }, true, false, attempt.operation, (phase) => {
            if (phase === "refused") {
              attempt.post = "refused";
              return;
            }
            checkErasureDispatch(attempt);
            attempt.post = "outstanding";
          },
        );
        if (response?.success !== true) throw new Error("Account erasure response could not be confirmed");
        attempt.post = "confirmed";
        return response;
      } catch (failure) {
        if (attempt.post === "outstanding" || getAccountErasureRefusalCode(failure)) throw failure;
        // Preparation can fail before a POST or after a definite refusal.
        checkErasureDispatch(attempt);
        throw attempt.post === "refused" ? ERASURE_RETRY_INTERRUPTED : ERASURE_PREPARATION_FAILED;
      }
    },
    onSuccess: () => {
      const attempt = activeAttempt.current;
      if (attempt && isOriginalOperation(attempt)) onErased();
    },
    gcTime: 0,
  });

  return {
    error, isError, isSuccess,
    isPending: snapshot.status === "pending",
    unconfirmed: snapshot.status === "unconfirmed",
    acknowledgeUnconfirmed: () => {
      if (snapshot.status === "unconfirmed" && store.getSnapshot() === snapshot) store.publish(IDLE);
    },
    reset: () => {
      cancelDispatch();
      reset();
    },
    mutate: (password: string) => {
      if (!isAccountErasureOnline() || store.getSnapshot().status !== "idle") return;
      const attempt: ErasureAttempt = {
        operation: captureOperationLifetime(),
        password,
        disconnected: false,
        cancelled: false,
        post: "unsent",
      };
      activeAttempt.current = attempt;
      const unsubscribe = subscribeToErasureConnection(online => {
        if (!online) attempt.disconnected = true;
      });
      store.publish({ status: "pending" });
      void (async () => {
        let outcome = IDLE;
        try {
          await mutateAsync();
        } catch (failure) {
          if (attempt.post === "outstanding" && !getAccountErasureRefusalCode(failure)) {
            outcome = { status: "unconfirmed" };
          }
        } finally {
          unsubscribe();
          attempt.password = null;
          activeAttempt.current = null;
          store.publish(outcome);
        }
      })();
    },
  };
}

/**
 * Discard the dialog's mutation cache entries on close or unmount, including
 * entries for pending requests. The shared request status survives cleanup.
 */
export function useForgetErasurePassword(): () => void {
  const queryClient = useQueryClient();
  return useCallback(() => {
    const cache = queryClient.getMutationCache();
    cache.findAll({ mutationKey: ERASURE_MUTATION_KEY }).forEach((mutation) => cache.remove(mutation));
  }, [queryClient]);
}
