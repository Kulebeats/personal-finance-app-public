import { useLayoutEffect, useRef } from "react";
import { useIsMutating, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";
import { HouseholdActionOfflineError, isHouseholdActionOnline, useHouseholdActionMutation } from "@/hooks/household-action-online";
import { toastActionError } from "@/lib/actionErrorToast";
import { apiCall, type ApiError } from "@/lib/api";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";

const PATH = "/notifications/quiet-hours";
export const quietHoursKey = ["quietHours"] as const;
const saveKey = ["quietHours", "save"] as const;

const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** The four fields the server stores for the signed-in user. */
const quietHoursSchema = z.object({
  enabled: z.boolean(),
  startTime: timeOfDay,
  endTime: timeOfDay,
  timezone: z.string().min(1).max(64),
}).strict();
const replySchema = z.object({ success: z.literal(true), data: quietHoursSchema });

export type QuietHours = z.infer<typeof quietHoursSchema>;

export const isTimeOfDay = (value: string) => timeOfDay.safeParse(value).success;

export function sameQuietHours(left: QuietHours, right: QuietHours) {
  return left.enabled === right.enabled && left.startTime === right.startTime
    && left.endTime === right.endTime && left.timezone === right.timezone;
}

class QuietHoursChangedError extends Error {}

/** `baseline` is what the member was looking at when they chose Save. */
type QuietHoursSave = {
  values: QuietHours; baseline: QuietHours; operation: OperationLifetime | null; sent: boolean;
  /** Completed reads, failed ones included, when the request left. */
  readsBefore?: number;
};

function completedReads(client: QueryClient) {
  const read = client.getQueryState(quietHoursKey);
  return (read?.dataUpdateCount ?? 0) + (read?.errorUpdateCount ?? 0);
}

function readIsCurrent(client: QueryClient, baseline: QuietHours) {
  const read = client.getQueryState<QuietHours>(quietHoursKey);
  return read?.status === "success" && read.fetchStatus === "idle" && !read.isInvalidated && read.data === baseline;
}

/** Without the server's own refusal, a request that left may have been stored. */
function mayBeStored({ status }: ApiError, sent: boolean) {
  return sent && (status === undefined || status === 408 || status >= 500);
}

function reportFailure(error: ApiError, sent: boolean) {
  if (error instanceof StaleOperationError) return;
  if (mayBeStored(error, sent)) {
    toast.error("We couldn't confirm whether your quiet hours were saved", {
      description: "Check the quiet hours shown here before you save again.",
    });
    return;
  }
  const guidance = error instanceof HouseholdActionOfflineError ? "The connection dropped. Reconnect, then save again."
    : error instanceof QuietHoursChangedError ? "Your saved quiet hours were being refreshed. Check them, then save again."
      : undefined;
  toastActionError("Your quiet hours were not saved", error, guidance);
}

export function useQuietHours() {
  return useQuery({
    queryKey: quietHoursKey,
    queryFn: async ({ signal }) => replySchema.parse(await apiCall<unknown>(PATH, { signal })).data,
  });
}

/** Sends one confirmed set of quiet hours. It never waits for a connection and never repeats itself. */
export function useSaveQuietHours() {
  const client = useQueryClient();
  const isOpen = useRef(false);
  useLayoutEffect(() => {
    isOpen.current = true;
    return () => { isOpen.current = false; };
  }, []);
  const isSaving = useIsMutating({ mutationKey: saveKey, exact: true }) > 0;
  const { mutateAsync } = useHouseholdActionMutation<QuietHours, QuietHoursSave>({
    mutationKey: saveKey,
    meta: { suppressErrorToast: true },
    mutationFn: async (save, admission) => {
      const beforeSend = (phase: "send" | "refused") => {
        save.sent = false;
        admission.assertBeforeSend();
        // The member left this screen before anything was sent.
        if (!isOpen.current) throw new StaleOperationError();
        if (!readIsCurrent(client, save.baseline)) throw new QuietHoursChangedError("The saved quiet hours changed before sending");
        save.sent = phase === "send";
        save.readsBefore = completedReads(client);
      };
      const reply = await apiCall<unknown>(
        PATH, { method: "PUT", body: JSON.stringify(save.values) }, true, false, save.operation, beforeSend,
      );
      const saved = replySchema.parse(reply).data;
      if (!sameQuietHours(saved, save.values)) throw new Error("The reply does not confirm these quiet hours");
      // A read that began before the save must not put the old hours back.
      await client.cancelQueries({ queryKey: quietHoursKey, exact: true });
      if (save.operation !== captureOperationLifetime()) throw new StaleOperationError();
      if (completedReads(client) !== save.readsBefore) {
        // Another read finished during the save. Only a new read can say which hours are stored now.
        await client.refetchQueries({ queryKey: quietHoursKey, exact: true });
        const read = client.getQueryState<QuietHours>(quietHoursKey);
        if (read?.status !== "success" || !read.data || !sameQuietHours(read.data, saved)) {
          throw new Error("The saved quiet hours could not be confirmed");
        }
        return saved;
      }
      client.setQueryData<QuietHours>(quietHoursKey, saved);
      return saved;
    },
    onSuccess: () => { toast.success("Quiet hours saved"); },
    onError: (error, save) => {
      reportFailure(error, save.sent);
      if (mayBeStored(error, save.sent)) void client.invalidateQueries({ queryKey: quietHoursKey, exact: true });
    },
  });

  /** Resolves true only when the server confirmed exactly these values. */
  const save = async (values: QuietHours, baseline: QuietHours) => {
    if (!isHouseholdActionOnline() || client.isMutating({ mutationKey: saveKey, exact: true }) > 0
      || !readIsCurrent(client, baseline)) return false;
    try {
      await mutateAsync({ values, baseline, operation: captureOperationLifetime(), sent: false });
      return true;
    } catch {
      return false; // reportFailure has told the member. The form keeps their choices.
    }
  };
  return { save, isSaving };
}
