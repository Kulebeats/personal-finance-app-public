/** FIN-06: the refund links of one transaction, as far as this member can see them. */
import { useMutation, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { MoneyDto } from "@shared/money";
import { apiCall, transactionsApi, type ApiResponse, type Transaction } from "@/lib/api";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import type { HttpError } from "@/lib/queryClient";
import { invalidateReportsForChange } from "@/hooks/use-reports";
import { transactionKeys } from "@/hooks/useTransactions";
import { ANY_ROW, clearRefused, markRefused, refusalClock, wasRefusedSince } from "./refundRefusals";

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
const allLinksKey = [...refundReadsKey, "links"];
const allCandidatesKey = [...refundReadsKey, "candidates"];
const linksKey = (transactionId: string) => [...allLinksKey, transactionId];
const candidatesKey = (search: string) => [...allCandidatesKey, search];

const rowsIn = ({ original, refunds }: RefundLinks): string[] => [...(original ? [original] : []), ...refunds].map(row => row.id);

function isRefusal(error: unknown): boolean {
  const status = (error as HttpError | null)?.status;
  return status !== undefined && REFUSAL_STATUSES.includes(status);
}

export interface RefundRead<T> {
  /** The last rows read, kept through an outage and withdrawn by a refusal. */
  rows: T | undefined;
  isRefused: boolean;
  hasFailed: boolean;
  /** The rows are the server's latest answer: not failed, and not being read again. */
  isVerified: boolean;
  retry: () => void;
}

interface RefundReadSource<T> {
  queryKey: QueryKey;
  /** The row a refusal of this read covers. */
  subject: string;
  read: (signal: AbortSignal) => Promise<T>;
  rowIds: (data: T) => string[];
}

/**
 * A refusal is cached as null in place of the rows, so they stay withdrawn
 * through later outages and remounts until a read succeeds. The error is still
 * thrown: the query client's own handling of 401 and 403 depends on it.
 */
function useRefundRead<T extends object>({ queryKey, subject, read, rowIds }: RefundReadSource<T>): RefundRead<T> {
  const queryClient = useQueryClient();
  const query = useQuery<T | null>({
    queryKey,
    queryFn: async ({ signal }) => {
      const startedAt = refusalClock();
      try {
        const data = await read(signal);
        clearRefused(queryClient, [subject, ...rowIds(data)], startedAt);
        return data;
      } catch (error) {
        // A newer read aborts this one, whose late refusal then says nothing about now.
        if (!signal.aborted && isRefusal(error)) {
          markRefused(queryClient, [subject]);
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

export const useRefundLinks = (transactionId: string) => useRefundRead({
  queryKey: linksKey(transactionId),
  subject: transactionId,
  read: async signal => (await apiCall<ApiResponse<RefundLinks>>(`/transactions/${transactionId}/refunds`, { signal })).data,
  rowIds: rowsIn,
});

/** Expenses a refund might pay back; the caller leaves out those that cannot match. */
export const useRefundCandidates = (search: string) => useRefundRead({
  queryKey: candidatesKey(search),
  subject: ANY_ROW,
  read: async () => (await transactionsApi.list({ type: "expense", limit: CANDIDATE_LIMIT, ...(search ? { search } : {}) })).transactions,
  rowIds: expenses => expenses.map(expense => expense.id),
});

export interface RefundLinkChange {
  kind: "link" | "unlink";
  refundId: string;
  /** To unlink, the original the member was shown: the server keeps a newer link. */
  originalId: string;
}

/**
 * A refused change does not say which of its two rows the member lost, so both
 * are withdrawn: their own panels, and every other panel or search that names
 * either. Reads that name neither keep their rows.
 */
function withdrawPair(queryClient: QueryClient, { refundId, originalId }: RefundLinkChange): void {
  markRefused(queryClient, [refundId, originalId]);
  const isOfPair = ({ id }: { id: string }) => id === refundId || id === originalId;
  const panels = queryClient.getQueriesData<RefundLinks | null>({ queryKey: allLinksKey })
    .filter(([, links]) => links && (links.refunds.some(isOfPair) || (links.original && isOfPair(links.original))));
  const searches = queryClient.getQueriesData<Transaction[] | null>({ queryKey: allCandidatesKey })
    .filter(([, expenses]) => expenses?.some(isOfPair));
  for (const queryKey of [linksKey(refundId), linksKey(originalId), ...[...panels, ...searches].map(([key]) => key)]) {
    queryClient.removeQueries({ queryKey, exact: true, type: "inactive" });
    // What is still on screen gets the null a refused read would leave.
    queryClient.setQueryData<object | null>(queryKey, shown => shown && null);
  }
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
    onMutate: () => ({ operation: captureOperationLifetime(), startedAt: refusalClock() }),
    onSuccess: async ({ data }, { kind, refundId, originalId }, { operation, startedAt }) => {
      // A read that began before the write must not land after it.
      await queryClient.cancelQueries({ queryKey: refundReadsKey });
      if (captureOperationLifetime() !== operation) return;
      // The write's own answer is shown at once, so a failed refresh cannot leave the old state on screen.
      // Not if a row it names was refused meanwhile: then only a new read may show it.
      if (!wasRefusedSince(queryClient, [refundId, originalId, ...rowsIn(data)], startedAt)) {
        queryClient.setQueryData<RefundLinks | null>(linksKey(refundId), data);
        if (kind === "unlink") {
          queryClient.setQueryData<RefundLinks | null>(linksKey(originalId), shown =>
            shown && { ...shown, refunds: shown.refunds.filter(refund => refund.id !== refundId) });
        }
      }
      // A link changes no transaction, only budget figures.
      void queryClient.invalidateQueries({ queryKey: ["budgets"] });
      invalidateReportsForChange(queryClient, "transaction");
      void queryClient.invalidateQueries({ queryKey: refundReadsKey });
    },
    onError: async (error, change, started) => {
      if (isRefusal(error)) {
        // As above: a read that began before the refusal must not bring the rows back.
        await queryClient.cancelQueries({ queryKey: refundReadsKey });
        if (captureOperationLifetime() !== started?.operation) return;
        withdrawPair(queryClient, change);
      }
      // Any other failure keeps the rows, which may be out of date, so they are read again.
      void queryClient.invalidateQueries({ queryKey: refundReadsKey });
    },
  });
}
