/** FIN-06: the refund links of one transaction, as far as this member can see them. */
import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { MoneyDto } from "@shared/money";
import { apiCall, transactionsApi, type ApiResponse } from "@/lib/api";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import type { HttpError } from "@/lib/queryClient";
import { invalidateReportsForChange } from "@/hooks/use-reports";
import { transactionKeys } from "@/hooks/useTransactions";

export interface LinkedTransaction {
  id: string;
  name: string;
  date: string;
  amount: MoneyDto;
}

export interface RefundLinks {
  original: LinkedTransaction | null;
  refunds: LinkedTransaction[];
}

const CANDIDATE_LIMIT = 50;
/** Unauthorized, forbidden, not found: the member may no longer see these rows. */
const REFUSAL_STATUSES: readonly number[] = [401, 403, 404];

/** Both reads sit under the transaction keys, so any transaction write refreshes them. */
const refundReadsKey = [...transactionKeys.all, "refunds"];
const linksKey = (transactionId: string) => [...refundReadsKey, "links", transactionId];
const candidatesKey = (search: string) => [...refundReadsKey, "candidates", search];

export interface RefundRead<T> {
  /** The last rows read, kept through an outage and withdrawn by a refusal. */
  rows: T | undefined;
  isRefused: boolean;
  hasFailed: boolean;
  /** The rows are the server's latest answer: not failed, and not being read again. */
  isVerified: boolean;
  retry: () => void;
}

/**
 * A refusal is cached as null in place of the rows, so they stay withdrawn
 * through later outages and remounts until a read succeeds. The error is still
 * thrown: the query client's own handling of 401 and 403 depends on it.
 */
function useRefundRead<T extends object>(queryKey: QueryKey, read: (signal: AbortSignal) => Promise<T>): RefundRead<T> {
  const queryClient = useQueryClient();
  const query = useQuery<T | null>({
    queryKey,
    queryFn: async ({ signal }) => {
      try {
        return await read(signal);
      } catch (error) {
        const status = (error as HttpError | null)?.status;
        // A newer read aborts this one, whose late refusal then says nothing about now.
        if (!signal.aborted && status !== undefined && REFUSAL_STATUSES.includes(status)) {
          queryClient.setQueryData(queryKey, null);
          queryClient.removeQueries({ queryKey: refundReadsKey, type: "inactive" });
        }
        throw error;
      }
    },
  });
  const data: T | null | undefined = query.data;
  return {
    rows: data ?? undefined,
    isRefused: data === null,
    hasFailed: query.isError,
    isVerified: query.isSuccess && data !== null && query.fetchStatus === "idle",
    retry: () => void query.refetch(),
  };
}

export const useRefundLinks = (transactionId: string) => useRefundRead(linksKey(transactionId),
  async signal => (await apiCall<ApiResponse<RefundLinks>>(`/transactions/${transactionId}/refunds`, { signal })).data);

/** Expenses a refund might pay back; the caller leaves out those that cannot match. */
export const useRefundCandidates = (search: string) => useRefundRead(candidatesKey(search),
  async () => (await transactionsApi.list({ type: "expense", limit: CANDIDATE_LIMIT, ...(search ? { search } : {}) })).transactions);

export interface RefundLinkChange {
  kind: "link" | "unlink";
  refundId: string;
  /** To unlink, the original the member was shown: the server keeps a newer link. */
  originalId: string;
}

/** The caller shows any failure beside the control that caused it. */
export function useChangeRefundLink() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: ({ kind, refundId, originalId }: RefundLinkChange) => kind === "link"
      ? apiCall<ApiResponse<RefundLinks>>(`/transactions/${refundId}/refund-of`,
        { method: "PUT", body: JSON.stringify({ originalTransactionId: originalId }) })
      : apiCall<ApiResponse<RefundLinks>>(`/transactions/${refundId}/refund-of/${originalId}`, { method: "DELETE" }),
    onMutate: captureOperationLifetime,
    onSuccess: async ({ data }, { kind, refundId, originalId }, operation) => {
      // A read that began before the write must not land after it.
      await queryClient.cancelQueries({ queryKey: refundReadsKey });
      if (captureOperationLifetime() !== operation) return;
      // The write's own answer is shown at once, so a failed refresh cannot leave the old state on screen.
      queryClient.setQueryData<RefundLinks | null>(linksKey(refundId), data);
      if (kind === "unlink") {
        queryClient.setQueryData<RefundLinks | null>(linksKey(originalId), shown =>
          shown && { ...shown, refunds: shown.refunds.filter(refund => refund.id !== refundId) });
      }
      // A link changes no transaction, only budget figures.
      void queryClient.invalidateQueries({ queryKey: ["budgets"] });
      invalidateReportsForChange(queryClient, "transaction");
      void queryClient.invalidateQueries({ queryKey: refundReadsKey });
    },
    // A refused change means the rows shown were out of date, or may no longer be this member's to see.
    onError: () => { void queryClient.invalidateQueries({ queryKey: refundReadsKey }); },
  });
}
