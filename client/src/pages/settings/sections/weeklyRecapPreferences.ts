import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { apiCall } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import { throwIfResNotOk } from "@/lib/queryClient";

export interface WeeklyRecapSettings {
  enabled: boolean;
  emailEnabled: boolean;
  dayOfWeek: number;
  includeGoals: boolean;
  includeRecurring: boolean;
}

type RecapPatch = Partial<WeeklyRecapSettings>;
type SendCheck = (phase: "send" | "refused") => void;

const path = "/weekly-recap/settings";
export const SETTINGS_KEY = ["weekly-recap-settings"] as const;
const settingsFilter = { queryKey: SETTINGS_KEY, exact: true } as const;
export const SAVE_FILTER = { mutationKey: [...SETTINGS_KEY, "save"], exact: true } as const;
export const SETTING_FIELDS = ["enabled", "emailEnabled", "dayOfWeek", "includeGoals", "includeRecurring"] as const;

export const isCurrentRecapSession = (operation: OperationLifetime | null) =>
  operation === captureOperationLifetime() && operation?.active !== false;

function assertCurrent(operation: OperationLifetime | null) {
  if (!isCurrentRecapSession(operation)) throw new StaleOperationError();
}

class InvalidRecapSettings extends Error {
  constructor() {
    super("Invalid weekly recap settings response. Please try again.");
  }
}

class UnconfirmedRecapSave extends Error {
  constructor(message = "Weekly recap settings are temporarily unavailable. Check the current settings before retrying.") {
    super(message);
  }
}

export function recapReadErrorMessage(error: Error | null) {
  return error instanceof InvalidRecapSettings ? error.message : "Unable to load weekly recap preferences.";
}

export function recapSaveErrorMessage(error: unknown) {
  return error instanceof InvalidRecapSettings || error instanceof UnconfirmedRecapSave ? error.message
    : userErrorMessage(error, "Could not save weekly recap preferences. Check the current settings before retrying.");
}

function errorStatus(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
    ? error.status : undefined;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code : undefined;
}

export function recapReadRefused(error: unknown): boolean {
  const status = errorStatus(error);
  return status === 401 || status === 403 || status === 404 || errorCode(error) === "SESSION_CONTEXT_CHANGED" ||
    (typeof error === "object" && error !== null && "authorityWithheld" in error && error.authorityWithheld === true);
}

function settingsFromResponse(result: unknown): WeeklyRecapSettings {
  if (typeof result !== "object" || result === null ||
    !("success" in result) || result.success !== true || !("data" in result)) throw new InvalidRecapSettings();
  const data = result.data;
  if (typeof data !== "object" || data === null ||
    !("enabled" in data) || typeof data.enabled !== "boolean" ||
    !("emailEnabled" in data) || typeof data.emailEnabled !== "boolean" ||
    !("includeGoals" in data) || typeof data.includeGoals !== "boolean" ||
    !("includeRecurring" in data) || typeof data.includeRecurring !== "boolean" ||
    !("dayOfWeek" in data) || typeof data.dayOfWeek !== "number" ||
    !Number.isInteger(data.dayOfWeek) || data.dayOfWeek < 0 || data.dayOfWeek > 6) {
    throw new InvalidRecapSettings();
  }
  return {
    enabled: data.enabled, emailEnabled: data.emailEnabled, dayOfWeek: data.dayOfWeek,
    includeGoals: data.includeGoals, includeRecurring: data.includeRecurring,
  };
}

async function checkReadResponse(response: Response) {
  try {
    await throwIfResNotOk(response);
  } catch (error) {
    if (errorStatus(error) === response.status) throw error;
    throw Object.assign(new Error("Unable to load weekly recap preferences.", { cause: error }), {
      status: response.status,
    });
  }
}

export function recapSettingsOptions(operation: OperationLifetime | null) {
  return queryOptions({
    queryKey: SETTINGS_KEY,
    queryFn: async ({ client, signal }) => {
      assertCurrent(operation);
      const previous = client.getQueryState(SETTINGS_KEY)?.error;
      try {
        const response = await protectedFetch(`/api${path}`, { credentials: "include", signal }, operation);
        await checkReadResponse(response);
        const result: unknown = await response.json();
        assertCurrent(operation);
        return settingsFromResponse(result);
      } catch (error) {
        assertCurrent(operation);
        if (recapReadRefused(previous) && !recapReadRefused(error)) {
          throw Object.assign(new Error("Unable to load weekly recap preferences.", { cause: error }), {
            authorityWithheld: true, status: errorStatus(error),
          });
        }
        throw error;
      }
    },
    retry: false,
  });
}

function matchesPatch(patch: RecapPatch, settings: WeeklyRecapSettings) {
  return SETTING_FIELDS.every(field => patch[field] === undefined || patch[field] === settings[field]);
}

// Used directly by the section's CSRF and wire-contract tests.
export async function updateWeeklyRecapSettings(
  patch: RecapPatch,
  operation = captureOperationLifetime(),
  beforeSend?: SendCheck,
): Promise<WeeklyRecapSettings> {
  const result = await apiCall<unknown>(path, { method: "PATCH", body: JSON.stringify(patch) },
    true, false, operation, beforeSend);
  const saved = settingsFromResponse(result);
  if (!matchesPatch(patch, saved)) throw new InvalidRecapSettings();
  return saved;
}

export function confirmedRecapSettings(client: QueryClient) {
  const state = client.getQueryState<WeeklyRecapSettings>(SETTINGS_KEY);
  return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated ? state.data : undefined;
}

export async function saveRecapSettings(
  client: QueryClient,
  operation: OperationLifetime | null,
  patch: RecapPatch,
  assertBeforeSend: () => void,
  beginReadback: () => void,
) {
  const read: { dispatched: boolean; latest?: WeeklyRecapSettings; refused: boolean } = {
    dispatched: false, refused: false,
  };
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (!read.dispatched || event.query.queryKey.length !== 1 || event.query.queryKey[0] !== SETTINGS_KEY[0] ||
      event.type !== "updated") return;
    if (recapReadRefused(event.query.state.error)) read.refused = true;
    if (event.action.type === "success" && !event.action.manual) {
      read.latest = client.getQueryData<WeeklyRecapSettings>(SETTINGS_KEY);
    }
  });
  try {
    assertBeforeSend();
    const saved = await updateWeeklyRecapSettings(patch, operation, phase => {
      if (phase === "refused") read.dispatched = false;
      assertBeforeSend();
      read.dispatched = phase === "send";
      read.latest = undefined;
    });
    assertCurrent(operation);
    if (read.refused) throw new UnconfirmedRecapSave();
    await client.cancelQueries(settingsFilter);
    assertCurrent(operation);
    const current = client.getQueryState(SETTINGS_KEY);
    const latest = read.latest;
    if (read.refused || current?.status === "error" || current?.isInvalidated ||
      (latest && !matchesPatch(patch, latest))) throw new UnconfirmedRecapSave();
    const confirmed = latest ?? saved;
    client.setQueryData(SETTINGS_KEY, confirmed);
    return confirmed;
  } catch (error) {
    assertCurrent(operation);
    const code = errorCode(error);
    if (read.dispatched && recapReadRefused(error) &&
      code !== "CSRF_INVALID" && code !== "STEP_UP_REQUIRED" && code !== "INVALID_CREDENTIALS") {
      await client.cancelQueries(settingsFilter);
      assertCurrent(operation);
      client.getQueryCache().find(settingsFilter)?.reset();
      void client.invalidateQueries({ ...settingsFilter, refetchType: "all" });
      throw error;
    }
    const status = errorStatus(error);
    const ambiguous = read.dispatched && (status === undefined || status === 408 || status >= 500);
    if (!(error instanceof UnconfirmedRecapSave) && !ambiguous) throw error;
    await client.cancelQueries(settingsFilter);
    assertCurrent(operation);
    beginReadback();
    // Cancellation can restore an earlier refusal. Wait for a deliberate read in that case.
    if (!recapReadRefused(client.getQueryState(SETTINGS_KEY)?.error)) {
      void client.invalidateQueries({ ...settingsFilter, refetchType: "all" });
    }
    throw error instanceof InvalidRecapSettings ? error : new UnconfirmedRecapSave();
  } finally {
    unsubscribe();
  }
}
