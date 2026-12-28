import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { queryOptions, useIsMutating, useMutation, useQuery, useQueryClient, type MutateOptions, type QueryClient, type UseMutationResult } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiCall } from "@/lib/api";
import { toastActionError } from "@/lib/actionErrorToast";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import type { HouseholdMemberDto } from "@shared/household-members";
import { HouseholdActionOfflineError, isHouseholdActionOnline, subscribeHouseholdConnectivity } from "./household-action-online";
import { rosterAuthorityWithheld, sameMembership } from "./member-action-intent";

const consentPath = "/ai/consent";
const consentKey = ["aiConsent"] as const;
const consentFilter = { queryKey: consentKey, exact: true } as const;
const updateKey = ["aiConsent", "decision"] as const;
const updateFilter = { mutationKey: updateKey, exact: true } as const;
const profileKey = ["profile"] as const;
const rosterKey = ["householdMembers"] as const;

export interface AIConsentStatus {
  consentGiven: boolean;
  consentDate: string | null;
  consentVersion: string | null;
  currentVersion: string;
  needsReconsent: boolean;
}

/** A grant names the disclosure version the actor was shown. */
export type AIConsentDecision =
  | { consentGiven: true; consentVersion: string }
  | { consentGiven: false };

export interface UpdateAIConsentResponse {
  consentGiven: boolean;
  consentDate: string;
  consentVersion: string | null;
}

interface ConsentOrigin {
  consent: AIConsentStatus | undefined;
  profileId: string | undefined;
  member: HouseholdMemberDto | undefined;
}

type DecisionCallbacks = MutateOptions<UpdateAIConsentResponse, Error, AIConsentDecision>;
type AuthorityError = Error & { status?: number; authorityWithheld?: boolean };
type ConsentAttempt = {
  decision: AIConsentDecision;
  operation: OperationLifetime | null;
  assertBeforeSend: () => void;
};

class ConsentNeedsReadback extends Error {
  constructor() {
    super("Could not confirm the AI consent change");
  }
}

const isCurrent = (operation: OperationLifetime | null) =>
  captureOperationLifetime() === operation && operation?.active !== false;

function assertCurrent(operation: OperationLifetime | null) {
  if (!isCurrent(operation)) throw new StaleOperationError();
}

const isDateString = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

function consentOptions(operation: OperationLifetime | null) {
  return queryOptions({
    queryKey: consentKey,
    queryFn: async ({ signal }) => {
      assertCurrent(operation);
      // The AI endpoints return raw consent payloads.
      const data = await apiCall<Partial<AIConsentStatus> | null>(consentPath, { signal }, true, false, operation);
      assertCurrent(operation);
      if (!data || typeof data.consentGiven !== "boolean" || typeof data.needsReconsent !== "boolean" ||
          typeof data.currentVersion !== "string" || !data.currentVersion.trim() ||
          (data.consentDate !== null && !isDateString(data.consentDate)) ||
          (data.consentVersion !== null && typeof data.consentVersion !== "string") ||
          (!data.consentGiven && data.consentVersion !== null) ||
          data.needsReconsent !== (data.consentGiven && data.consentVersion !== data.currentVersion)) {
        throw new Error("Could not load the current AI consent status.");
      }
      return data as AIConsentStatus;
    },
    retry: false,
  });
}

function matchesDecision(
  data: Partial<Pick<AIConsentStatus, "consentGiven" | "consentVersion">>,
  decision: AIConsentDecision,
) {
  return data.consentGiven === decision.consentGiven &&
    data.consentVersion === (decision.consentGiven ? decision.consentVersion : null);
}

function assertConsentUsable(client: QueryClient) {
  const state = client.getQueryState(consentKey);
  // The standalone mutation API also serves callers without a status observer.
  if (state && (state.status !== "success" || state.isInvalidated || state.fetchStatus === "paused")) {
    throw new Error("Please load the current AI consent status before changing it.");
  }
}

function captureConsentAuthority(client: QueryClient, operation: OperationLifetime | null, origin: ConsentOrigin) {
  const { consent, profileId, member } = origin;
  const scope = operation?.expectations;
  let knowsConsent = !!scope;
  let knowsProfile = !!scope;
  let knowsRoster = !!scope;
  return () => {
    if (!consent || !profileId || !member || member.userId !== profileId ||
        (member.role !== "owner" && member.role !== "admin") ||
        (scope && (scope.subject !== profileId || !scope.household))) return false;

    const status = client.getQueryState<AIConsentStatus>(consentKey);
    const profile = client.getQueryState<{ id: string }, AuthorityError>(profileKey);
    const roster = client.getQueryState<HouseholdMemberDto[], AuthorityError>(rosterKey);
    // Signed surfaces always require cache evidence. Isolated unsigned consumers
    // can supply a snapshot without mounting all three queries.
    knowsConsent ||= status !== undefined;
    knowsProfile ||= profile !== undefined;
    knowsRoster ||= roster !== undefined;
    const current = status?.data;
    if (knowsConsent && (status?.status !== "success" || status.isInvalidated || status.fetchStatus === "paused" ||
        !current || current.consentGiven !== consent.consentGiven || current.consentDate !== consent.consentDate ||
        current.consentVersion !== consent.consentVersion || current.currentVersion !== consent.currentVersion ||
        current.needsReconsent !== consent.needsReconsent)) return false;
    if (knowsProfile && (profile?.status !== "success" || profile.fetchStatus === "paused" ||
        rosterAuthorityWithheld(profile.error) || profile.data?.id !== profileId)) return false;
    if (knowsRoster && (rosterAuthorityWithheld(roster?.error) || roster?.fetchStatus === "paused" ||
        !Array.isArray(roster?.data) ||
        !sameMembership(member, roster.data.find(row => row?.userId === profileId)))) return false;
    return true;
  };
}

async function sendDecision(client: QueryClient, { decision, operation, assertBeforeSend }: ConsentAttempt) {
  assertBeforeSend();
  let outstanding = false;
  let readCountAtSend: number | undefined;
  let data: Partial<UpdateAIConsentResponse> | null | undefined;
  try {
    data = await apiCall<Partial<UpdateAIConsentResponse> | null | undefined>(consentPath, {
      method: "POST",
      body: JSON.stringify(decision),
    }, true, false, operation, phase => {
      if (phase === "refused") outstanding = false;
      assertBeforeSend();
      if (phase === "send") {
        outstanding = true;
        readCountAtSend = client.getQueryState(consentKey)?.dataUpdateCount;
      }
    });
  } catch (error) {
    assertCurrent(operation);
    const status = (error as { status?: number } | null)?.status;
    if (status === 409 || (outstanding && (status === undefined || status === 408 || status >= 500))) {
      throw new ConsentNeedsReadback();
    }
    throw error;
  }
  if (!data || !matchesDecision(data, decision) || !isDateString(data.consentDate)) {
    throw new ConsentNeedsReadback();
  }

  await client.cancelQueries(consentFilter);
  assertCurrent(operation);
  const current = client.getQueryState<AIConsentStatus>(consentKey);
  if (current?.status === "error" || current?.isInvalidated) {
    throw new ConsentNeedsReadback();
  }
  const previous = current?.data;
  if (decision.consentGiven && previous && previous.currentVersion !== decision.consentVersion) {
    throw new ConsentNeedsReadback();
  }
  if (current && previous && current.dataUpdateCount !== readCountAtSend &&
      (!matchesDecision(previous, decision) || previous.needsReconsent)) {
    throw new ConsentNeedsReadback();
  }
  const confirmed = data as UpdateAIConsentResponse;
  const currentVersion = confirmed.consentVersion ?? previous?.currentVersion;
  if (currentVersion) {
    client.setQueryData<AIConsentStatus>(consentKey, {
      ...previous,
      ...confirmed,
      currentVersion,
      needsReconsent: false,
    });
  }
  return confirmed;
}

export function useAIConsent() {
  return useQuery(consentOptions(captureOperationLifetime()));
}

export function useUpdateAIConsent(origin?: ConsentOrigin) {
  const client = useQueryClient();
  const operation = captureOperationLifetime();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const isPending = useIsMutating(updateFilter) > 0;
  const mutation = useMutation<UpdateAIConsentResponse, Error, ConsentAttempt>({
    mutationKey: updateKey,
    networkMode: "always",
    retry: false,
    meta: { suppressErrorToast: true },
    mutationFn: attempt => sendDecision(client, attempt),
    onSuccess: (data, attempt) => {
      if (isCurrent(attempt.operation)) toast.success(data.consentGiven ? "AI features enabled" : "AI features disabled");
    },
    onError: async (error, attempt) => {
      if (!isCurrent(attempt.operation) || error instanceof StaleOperationError) return;
      if (error instanceof ConsentNeedsReadback) {
        await client.cancelQueries(consentFilter);
        if (!isCurrent(attempt.operation)) return;
        // Withdraw the cached decision until a GET that started after the POST result confirms it.
        client.getQueryCache().find(consentFilter)?.reset();
        void client.fetchQuery(consentOptions(attempt.operation)).catch(() => { /* The status query reports the failure. */ });
        toast.error(error.message, { description: "Check the current consent status before trying again." });
        return;
      }
      toastActionError("Failed to update AI consent", error, error instanceof HouseholdActionOfflineError
        ? "Reconnect and review the AI consent decision before trying again."
        : "Review the current AI consent and permissions before trying again.");
    },
  });
  const { mutateAsync: execute } = mutation;

  const mutateAsync = async (decision: AIConsentDecision, callbacks?: DecisionCallbacks) => {
    let disconnected = false;
    let authorityChanged = false;
    const checkAuthority = origin && captureConsentAuthority(client, operation, origin);
    const observeAuthority = () => {
      if (checkAuthority && !authorityChanged && !checkAuthority()) authorityChanged = true;
    };
    const assertBeforeSend = () => {
      assertCurrent(operation);
      if (!mounted.current) throw new StaleOperationError();
      if (disconnected || !isHouseholdActionOnline()) throw new HouseholdActionOfflineError();
      assertConsentUsable(client);
      observeAuthority();
      if (authorityChanged) throw new Error("Please review the current AI consent and household permissions before changing it.");
    };
    assertBeforeSend();
    if (client.isMutating(updateFilter)) throw new Error("An AI consent change is already in progress.");

    // Capture brief disconnects while TanStack or CSRF is preparing the request.
    const unsubscribe = subscribeHouseholdConnectivity(online => { if (!online) disconnected = true; });
    const unsubscribeAuthority = checkAuthority && client.getQueryCache().subscribe(({ type, query }) => {
      if (type !== "updated" && type !== "removed") return;
      const [key] = query.queryKey;
      if (query.queryKey.length === 1 && (key === consentKey[0] || key === profileKey[0] || key === rosterKey[0])) {
        observeAuthority();
      }
    });
    try {
      return await execute({ decision: { ...decision }, operation, assertBeforeSend }, callbacks && {
        onSuccess: (data, attempt, ...rest) => {
          if (isCurrent(operation)) callbacks.onSuccess?.(data, attempt.decision, ...rest);
        },
        onError: (error, attempt, ...rest) => {
          if (isCurrent(operation) && !(error instanceof StaleOperationError)) callbacks.onError?.(error, attempt.decision, ...rest);
        },
        onSettled: (data, error, attempt, ...rest) => {
          if (isCurrent(operation) && !(error instanceof StaleOperationError)) callbacks.onSettled?.(data, error, attempt.decision, ...rest);
        },
      });
    } finally {
      unsubscribe();
      unsubscribeAuthority?.();
    }
  };
  const mutate = (decision: AIConsentDecision, callbacks?: DecisionCallbacks) => {
    void mutateAsync(decision, callbacks).catch(() => { /* The mutation reports dispatched failures. */ });
  };
  return {
    ...mutation,
    variables: mutation.variables?.decision,
    mutate,
    mutateAsync,
    isPending,
    online,
  } as UseMutationResult<UpdateAIConsentResponse, Error, AIConsentDecision> & { online: boolean };
}
