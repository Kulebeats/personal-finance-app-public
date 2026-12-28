import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, type MutateOptions, type UseMutationOptions, type UseMutationResult } from "@tanstack/react-query";
import { apiCall } from "@/lib/api";
import {
  assertOperationLifetime,
  captureOperationLifetime,
  StaleOperationError,
  subscribeOperationLifetimeRetirement,
  type OperationLifetime,
} from "@/lib/operation-lifetime";

export function isHouseholdActionOnline(): boolean {
  return onlineManager.isOnline() && globalThis.navigator?.onLine !== false;
}

export function subscribeHouseholdConnectivity(listener: (online: boolean) => void): () => void {
  const refresh = () => listener(isHouseholdActionOnline());
  const disconnect = () => listener(false);
  const unsubscribe = onlineManager.subscribe(online => listener(online && globalThis.navigator?.onLine !== false));
  globalThis.window?.addEventListener("online", refresh);
  globalThis.window?.addEventListener("offline", disconnect);
  return () => {
    unsubscribe();
    globalThis.window?.removeEventListener("online", refresh);
    globalThis.window?.removeEventListener("offline", disconnect);
  };
}

export class HouseholdActionOfflineError extends Error {
  constructor() {
    super("This household action requires an internet connection");
  }
}

interface HouseholdActionAdmission {
  assertBeforeSend: () => void;
  send<T>(endpoint: string, options: RequestInit): Promise<T>;
  dispose: () => void;
}

function captureHouseholdAction(): HouseholdActionAdmission {
  const operation = captureOperationLifetime();
  let disconnected = !isHouseholdActionOnline();
  let sessionRetired = false;
  let stopListening: (() => void) | undefined;
  const dispose = () => {
    stopListening?.();
    stopListening = undefined;
  };
  if (!disconnected) {
    const unsubscribeConnection = subscribeHouseholdConnectivity((online) => {
      if (online) return;
      disconnected = true;
      dispose();
    });
    const unsubscribeLifetime = subscribeOperationLifetimeRetirement((retired) => {
      if (operation !== null && retired !== operation) return;
      sessionRetired = true;
      dispose();
    });
    stopListening = () => {
      unsubscribeConnection();
      unsubscribeLifetime();
    };
  }
  const assertBeforeSend = () => {
    if (sessionRetired || operation !== captureOperationLifetime()) throw new StaleOperationError();
    assertOperationLifetime(operation);
    if (disconnected || !isHouseholdActionOnline()) throw new HouseholdActionOfflineError();
  };
  return {
    dispose,
    assertBeforeSend,
    send: <T>(endpoint: string, options: RequestInit) =>
      apiCall<T>(endpoint, options, true, false, operation, assertBeforeSend),
  };
}

type AdmittedAction<TVariables> = { variables: TVariables; admission: HouseholdActionAdmission };

type HouseholdMutationOptions<TData, TVariables, TResult> = Omit<
  UseMutationOptions<TData, Error, TVariables, TResult | undefined>,
  "mutationFn" | "onMutate" | "networkMode" | "retry"
> & {
  mutationFn: (variables: TVariables, admission: HouseholdActionAdmission) => Promise<TData>;
  onMutate?: (variables: TVariables, admission: HouseholdActionAdmission) => TResult | undefined | Promise<TResult | undefined>;
};

function withActionVariables<TData, TVariables, TResult>(
  callbacks: MutateOptions<TData, Error, TVariables, TResult>,
): MutateOptions<TData, Error, AdmittedAction<TVariables>, TResult> {
  return {
    onSuccess: (data, { variables }, ...rest) => callbacks.onSuccess?.(data, variables, ...rest),
    onError: (error, { variables }, ...rest) => callbacks.onError?.(error, variables, ...rest),
    onSettled: (data, error, { variables }, ...rest) => callbacks.onSettled?.(data, error, variables, ...rest),
  };
}

export function useHouseholdActionMutation<TData, TVariables, TResult = undefined>(
  options: HouseholdMutationOptions<TData, TVariables, TResult>,
): UseMutationResult<TData, Error, TVariables, TResult | undefined> {
  const { mutationFn, onMutate, onSuccess, onError, onSettled, ...config } = options;
  const mutation = useMutation<TData, Error, AdmittedAction<TVariables>, TResult | undefined>({
    ...config,
    networkMode: "always",
    retry: false,
    onMutate: ({ variables, admission }) => {
      admission.assertBeforeSend();
      return onMutate?.(variables, admission);
    },
    mutationFn: ({ variables, admission }) => {
      admission.assertBeforeSend();
      return mutationFn(variables, admission);
    },
    onSuccess: (data, { variables }, result, context) => onSuccess?.(data, variables, result, context),
    onError: (error, { variables }, result, context) => onError?.(error, variables, result, context),
    onSettled: (data, error, { variables }, result, context) => onSettled?.(data, error, variables, result, context),
  });
  const { mutateAsync: execute } = mutation;
  const mutateAsync = useCallback(async (
    variables: TVariables, callbacks?: MutateOptions<TData, Error, TVariables, TResult | undefined>,
  ) => {
    // Capture before React Query can await its cache or mutation preflight.
    const admission = captureHouseholdAction();
    try {
      return await execute({ variables, admission }, callbacks && withActionVariables(callbacks));
    } finally {
      admission.dispose();
    }
  }, [execute]);
  const mutate = useCallback((
    variables: TVariables, callbacks?: MutateOptions<TData, Error, TVariables, TResult | undefined>,
  ) => {
    void mutateAsync(variables, callbacks).catch(() => { /* The mutation result reports the error. */ });
  }, [mutateAsync]);
  // Mutation states still expose the caller's variables, while the cache keeps the admission with the attempt.
  return {
    ...mutation,
    variables: mutation.variables?.variables,
    mutate,
    mutateAsync,
  } as UseMutationResult<TData, Error, TVariables, TResult | undefined>;
}

type Confirmation = { action: string; operation: OperationLifetime | null };

export function useHouseholdActionConfirmation(action: string | null) {
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const active = useRef<Confirmation | null>(null);
  const dismiss = useCallback(() => {
    active.current = null;
    setConfirmation(null);
  }, []);

  const subscribe = useCallback((notify: () => void) => {
    return subscribeHouseholdConnectivity(online => {
      // Discard consent even when React batches the disconnect and reconnect.
      if (!online && active.current) dismiss();
      notify();
    });
  }, [dismiss]);
  const online = useSyncExternalStore(subscribe, isHouseholdActionOnline, isHouseholdActionOnline);

  useEffect(() => {
    dismiss();
    const unsubscribe = subscribeOperationLifetimeRetirement((operation) => {
      if (active.current?.operation === operation) dismiss();
    });
    return () => {
      active.current = null;
      unsubscribe();
    };
  }, [action, dismiss]);

  return {
    online,
    open: online && confirmation !== null && confirmation.action === action,
    setOpen(open: boolean) {
      if (!open || action === null || !isHouseholdActionOnline()) {
        dismiss();
        return;
      }
      const next = { action, operation: captureOperationLifetime() };
      active.current = next;
      setConfirmation(next);
    },
    claim() {
      const intent = active.current;
      if (!intent || intent !== confirmation) return false;
      if (!isHouseholdActionOnline() || intent.action !== action || intent.operation !== captureOperationLifetime()) {
        dismiss();
        return false;
      }
      dismiss();
      return true;
    },
  };
}
