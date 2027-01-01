import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { apiCall } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { assertOperationLifetime, captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { useHouseholdActionMutation } from "./household-action-online";
import { useToast } from "./use-toast";

interface CreationOptions<TInput> {
  endpoint: string;
  queryKey: QueryKey;
  success: { title: string; description: string };
  failure: string;
  canSubmit?: (input: TInput) => boolean;
}

class GrzEntryChanged extends Error {}
class GrzEntryUnconfirmed extends Error {}

function isApiRefusal(error: unknown) {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  return typeof status === "number" && status >= 400 && status < 500;
}

function isCurrent(operation: OperationLifetime | null | undefined) {
  return operation === captureOperationLifetime() && operation?.active !== false;
}

export function useCreateGrzRecord<
  TRecord extends { id: string; accountId?: string | null }, TInput extends { accountId?: string | null },
>(options: CreationOptions<TInput>) {
  const client = useQueryClient();
  const { toast } = useToast();
  async function refreshList(operation: OperationLifetime | null | undefined) {
    if (!isCurrent(operation)) return;
    const list = { queryKey: options.queryKey, exact: true };
    // Invalidation alone can join an older read if the cache has no data yet.
    await client.cancelQueries(list).catch(() => undefined);
    if (isCurrent(operation)) void client.invalidateQueries(list);
  }

  return useHouseholdActionMutation<TRecord, TInput, OperationLifetime | null>({
    meta: { suppressErrorToast: true },
    onMutate: () => captureOperationLifetime(),
    mutationFn: async (input, admission) => {
      const operation = captureOperationLifetime();
      const assertCurrentEntry = () => {
        admission.assertBeforeSend();
        if (options.canSubmit && !options.canSubmit(input)) throw new GrzEntryChanged();
      };
      assertCurrentEntry();
      let dispatched = false;
      let envelope: { success: true; data: TRecord };
      try {
        envelope = await apiCall<{ success: true; data: TRecord }>(options.endpoint, { method: "POST", body: JSON.stringify(input) },
          true, false, operation, phase => {
            if (phase === "refused") dispatched = false;
            assertCurrentEntry();
            if (phase === "send") dispatched = true;
          });
      } catch (error) {
        if (dispatched && !isApiRefusal(error)) throw new GrzEntryUnconfirmed();
        throw error;
      }
      assertOperationLifetime(operation);
      if (options.canSubmit && (envelope?.success !== true || typeof envelope.data?.id !== "string" ||
          !envelope.data.id || envelope.data.accountId !== (input.accountId ?? null))) {
        throw new GrzEntryUnconfirmed();
      }
      return envelope.data;
    },
    onSuccess: async (_record, _input, operation) => {
      await refreshList(operation);
      if (isCurrent(operation)) toast(options.success);
    },
    onError: async (error, _input, operation) => {
      if (error instanceof GrzEntryUnconfirmed) await refreshList(operation);
      if (!isCurrent(operation)) return;
      toast({
        title: "Error", variant: "destructive",
        description: error instanceof GrzEntryChanged
          ? "Review the account selection before trying again."
          : error instanceof GrzEntryUnconfirmed
            ? "The new record could not be verified. Check your securities before trying again."
            : userErrorMessage(error, options.failure),
      });
    },
  });
}
