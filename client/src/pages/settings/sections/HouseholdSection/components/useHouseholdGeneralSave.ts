import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useIsMutating, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiCall, type ApiError } from "@/lib/api";
import {
  captureOperationLifetime, StaleOperationError, type OperationLifetime,
} from "@/lib/operation-lifetime";
import {
  isHouseholdActionOnline, subscribeHouseholdConnectivity, useHouseholdActionMutation,
} from "@/hooks/household-action-online";
import { sameMembership } from "@/hooks/member-action-intent";
import { useHouseholdMembers, useProfile, type HouseholdMember, type UserProfile } from "@/hooks/use-settings";
import { householdGeneralAuthorityWithheld, readHouseholdGeneral } from "../household-general";
import type { HouseholdData } from "../types";

export type GeneralHousehold = HouseholdData["household"];
export type HouseholdGeneralPatch = { name?: string; currency?: string; fiscalYearStartMonth?: number };
type GeneralField = keyof HouseholdGeneralPatch;
type AuthorityError = ApiError & { authorityWithheld?: boolean };
type BeforeSend = Parameters<typeof apiCall>[5];
type HouseholdCurrencyData = { household: { id: string; currency: string | null } };

const generalKey = ["householdGeneral"] as const;
const householdKey = ["household"] as const;
const profileKey = ["profile"] as const;
const rosterKey = ["householdMembers"] as const;
const generalQueries = [generalKey, householdKey].map(queryKey => ({ queryKey, exact: true } as const));
const mutationFilter = { mutationKey: ["householdGeneral", "save"], exact: true } as const;

export class HouseholdGeneralChanged extends Error {
  constructor(readonly reason: "access" | "settings") {
    super(reason === "access" ? "Household access changed while preparing to save."
      : "Household settings changed while preparing to save.");
  }
}

export class UnconfirmedHouseholdGeneral extends Error {
  constructor() { super("Could not confirm the household update. Check the saved settings before trying again."); }
}

function belongsToHousehold(operation: OperationLifetime | null, householdId: string) {
  return !operation?.expectations || operation.expectations.household === householdId;
}

function authorityRefused(error?: AuthorityError | null) {
  return error?.authorityWithheld || error?.status === 401 || error?.status === 403 || error?.status === 404;
}

function readEditor(client: QueryClient, operation: OperationLifetime | null, householdId: string) {
  const profile = client.getQueryState<UserProfile>(profileKey);
  const roster = client.getQueryState<HouseholdMember[], AuthorityError>(rosterKey);
  const actor = profile?.data?.id;
  if (!actor || !belongsToHousehold(operation, householdId) || profile?.status !== "success" ||
      profile.fetchStatus === "paused" || roster?.fetchStatus === "paused" || authorityRefused(roster?.error) ||
      (operation?.expectations && operation.expectations.subject !== actor)) return;
  const member = roster?.data?.find(row => row?.userId === actor);
  if (member?.role === "owner" || member?.role === "admin") return member;
}

function matchesPatch(household: GeneralHousehold, patch: HouseholdGeneralPatch) {
  return (Object.keys(patch) as GeneralField[]).every(field => household[field] === patch[field]);
}

async function putGeneral(patch: HouseholdGeneralPatch, operation: OperationLifetime | null,
  expectedId = operation?.expectations?.household, beforeSend?: BeforeSend) {
  const reply = await apiCall<unknown>("/household/general", { method: "PUT", body: JSON.stringify(patch) },
    true, false, operation, beforeSend);
  const updated = readHouseholdGeneral(reply, expectedId);
  if (!matchesPatch(updated.household, patch)) throw new UnconfirmedHouseholdGeneral();
  return updated;
}

// The request helper also serves the standalone CSRF contract test.
export function updateHouseholdGeneral(patch: HouseholdGeneralPatch): Promise<HouseholdData> {
  return putGeneral(patch, captureOperationLifetime());
}

function captureIntent(client: QueryClient, shown: GeneralHousehold, patch: HouseholdGeneralPatch,
  operation: OperationLifetime | null) {
  const editor = readEditor(client, operation, shown.id);
  const fields = Object.keys(patch) as GeneralField[];
  const read = () => client.getQueryState<HouseholdData>(generalKey);
  const matchesShown = (row: GeneralHousehold | undefined) =>
    row?.id === shown.id && fields.every(field => row[field] === shown[field]);
  const sameSession = () => operation === captureOperationLifetime() && operation?.active !== false;
  const hasEditor = () => !!editor && sameMembership(editor, readEditor(client, operation, shown.id));
  let retired = false;
  let accessChanged = false;
  let settingsChanged = false;
  let dispatched = false;
  let readCountAtSend: number | undefined;
  let householdReadCountAtSend: number | undefined;
  let householdValidAtSend = false;

  function assertReady() {
    if (!sameSession() || retired) throw new StaleOperationError();
    if (accessChanged || !hasEditor()) throw new HouseholdGeneralChanged("access");
    const state = read();
    if (settingsChanged || state?.status !== "success" || state.fetchStatus !== "idle" ||
        state.isInvalidated || !matchesShown(state.data?.household)) throw new HouseholdGeneralChanged("settings");
  }

  assertReady();
  const dispose = client.getQueryCache().subscribe(({ query, type }) => {
    if (query.queryKey.length !== 1 || (type !== "updated" && type !== "removed")) return;
    const key = query.queryKey[0];
    if ((key === profileKey[0] || key === rosterKey[0]) && !hasEditor()) accessChanged = true;
    if (key === generalKey[0] && !dispatched) {
      const state = read();
      if (householdGeneralAuthorityWithheld(state?.error) || !matchesShown(state?.data?.household)) settingsChanged = true;
    }
  });

  return {
    patch, operation, householdId: shown.id, dispose, assertReady, sameSession,
    get dispatched() { return dispatched; },
    mayConfirm: () => sameSession() && !retired && !accessChanged && hasEditor(),
    retire() { retired = true; },
    markRefused() { dispatched = false; },
    markSent() {
      dispatched = true;
      readCountAtSend = read()?.dataUpdateCount;
      const household = client.getQueryState<HouseholdCurrencyData>(householdKey);
      householdReadCountAtSend = household?.dataUpdateCount;
      householdValidAtSend = household?.status === "success" && !household.isInvalidated &&
        household.data?.household?.id === shown.id;
    },
    latestConflicts() {
      const state = read();
      const row = state?.data?.household;
      if (state?.status !== "success" || state.isInvalidated || row?.id !== shown.id ||
          (state.dataUpdateCount !== readCountAtSend && !matchesPatch(row, patch))) return true;
      if (patch.currency === undefined) return false;
      const household = client.getQueryState<HouseholdCurrencyData, AuthorityError>(householdKey);
      const latest = household?.data?.household;
      return authorityRefused(household?.error) || (householdValidAtSend && household?.isInvalidated) ||
        (!!latest && (latest.id !== shown.id ||
        (household?.dataUpdateCount !== householdReadCountAtSend && latest.currency !== patch.currency)));
    },
  };
}

type SaveIntent = ReturnType<typeof captureIntent>;

async function cancelReads(client: QueryClient) {
  await Promise.all(generalQueries.map(filter => client.cancelQueries(filter)));
}

function recheck(client: QueryClient) {
  for (const filter of generalQueries) {
    void client.invalidateQueries({ ...filter, refetchType: "all" }, { cancelRefetch: false });
  }
}

function setHouseholdCurrency(client: QueryClient, householdId: string, currency: string | null) {
  const state = client.getQueryState<HouseholdCurrencyData, AuthorityError>(householdKey);
  if (state?.data?.household?.id !== householdId) return;
  if (authorityRefused(state.error)) {
    if (currency === null) client.getQueryCache().find(generalQueries[1])?.reset();
    return;
  }
  client.setQueryData<HouseholdCurrencyData>(householdKey, current => current && {
    ...current, household: { ...current.household, currency },
  });
}

function isUnconfirmed(intent: SaveIntent, error: unknown) {
  if (error instanceof UnconfirmedHouseholdGeneral) return true;
  const status = (error as ApiError | null)?.status;
  return intent.dispatched && (status === undefined || status === 408 || status >= 500);
}

export function useHouseholdGeneralSave(householdId: string) {
  const client = useQueryClient();
  const operation = useRef(captureOperationLifetime()).current;
  const active = useRef<SaveIntent | null>(null);
  useLayoutEffect(() => () => active.current?.retire(), []);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const subscribe = useCallback((notify: () => void) => client.getQueryCache().subscribe(notify), [client]);
  const read = useCallback(() => client.getQueryState<HouseholdData>(generalKey), [client]);
  const general = useSyncExternalStore(subscribe, read, read);
  const profile = useProfile();
  const roster = useHouseholdMembers();
  const profilePaused = profile.fetchStatus === "paused";
  const rosterPaused = roster.fetchStatus === "paused";
  const canEdit = !profilePaused && !rosterPaused && !!readEditor(client, operation, householdId);
  const profileId = profile.data?.id;
  const matchesSubject = !operation?.expectations || operation.expectations.subject === profileId;
  const roleKnown = !!profileId && !profile.error && !profilePaused && !rosterPaused &&
    roster.data?.some(row => row?.userId === profileId) && belongsToHousehold(operation, householdId) && matchesSubject;
  const ready = general?.status === "success" && general.fetchStatus === "idle" && !general.isInvalidated &&
    general.data?.household.id === householdId;
  const pending = useIsMutating(mutationFilter) > 0;

  const update = useHouseholdActionMutation({
    mutationKey: mutationFilter.mutationKey,
    meta: { suppressErrorToast: true },
    mutationFn: async (intent: SaveIntent, admission) => {
      intent.assertReady();
      try {
        const result = await putGeneral(intent.patch, intent.operation, intent.householdId, phase => {
          if (phase === "refused") intent.markRefused();
          admission.assertBeforeSend();
          intent.assertReady();
          if (phase === "send") intent.markSent();
        });
        await cancelReads(client);
        if (!intent.sameSession()) throw new StaleOperationError();
        if (!intent.mayConfirm() || intent.latestConflicts()) throw new UnconfirmedHouseholdGeneral();
        client.setQueryData<HouseholdData>(generalKey, current => current && {
          ...current, household: { ...current.household, ...intent.patch },
        });
        if (intent.patch.currency !== undefined) {
          setHouseholdCurrency(client, intent.householdId, result.household.currency);
        }
        recheck(client);
        return result;
      } catch (error) {
        if (!intent.sameSession()) throw new StaleOperationError();
        if (!isUnconfirmed(intent, error)) throw error;
        await cancelReads(client);
        if (!intent.sameSession()) throw new StaleOperationError();
        if (intent.patch.currency !== undefined) setHouseholdCurrency(client, intent.householdId, null);
        recheck(client);
        throw new UnconfirmedHouseholdGeneral();
      }
    },
  });

  async function save(shown: GeneralHousehold, patch: HouseholdGeneralPatch) {
    if (!isHouseholdActionOnline() || active.current || client.isMutating(mutationFilter) > 0) return false;
    const intent = captureIntent(client, shown, patch, operation);
    active.current = intent;
    try {
      await update.mutateAsync(intent);
      return intent.mayConfirm();
    } finally {
      intent.dispose();
      active.current = null;
    }
  }

  return { online, profile, roster, roleKnown, canEdit, ready, pending, save };
}
