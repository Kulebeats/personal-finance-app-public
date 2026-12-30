import { toastActionError } from "@/lib/actionErrorToast";
import { throwIfResNotOk } from "@/lib/queryClient";
import { protectedFetch } from "@/lib/protected-fetch";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { useQuery, useMutation, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";
import type { ReceiptDto } from "@shared/receipt-dto";
import type { OcrExtractedData } from "@shared/schema";
// apiCall attaches the x-csrf-token header (raw fetch 403s under CSRF
// enforcement) and self-heals on a stale token.
import { apiCall } from "@/lib/api";
import { accountKeys } from "./useAccounts";
import { tagKeys } from "./useTags";
import { invalidateReportsForChange, reportKeys } from "./use-reports";

export const receiptKeys = {
  all: ["receipts"] as const,
  lists: () => [...receiptKeys.all, "list"] as const,
  list: (filters: string) => [...receiptKeys.lists(), { filters }] as const,
  details: () => [...receiptKeys.all, "detail"] as const,
  detail: (id: string) => [...receiptKeys.details(), id] as const,
};

export interface UseReceiptsOptions {
  status?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

type RequestError = Error & { status?: number };
type ReceiptMutationContext = { operation: OperationLifetime | null; signal: AbortSignal };

function isCurrentMutation(context: ReceiptMutationContext | undefined): boolean {
  return !context || (!context.signal.aborted &&
    context.operation === captureOperationLifetime() && context.operation?.active !== false);
}

export type ReceiptTransactionAction =
  | { receiptAction: "reviewed" }
  | { receiptAction: "automatic"; receiptCurrency: string; receiptScanId: string };

export function useReceipts(options: UseReceiptsOptions = {}) {
  const queryKey = receiptKeys.list(JSON.stringify(options));

  return useQuery({
    queryKey,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (options.status) params.append("status", options.status);
      if (options.search) params.append("search", options.search);
      if (options.limit) params.append("limit", options.limit.toString());
      if (options.offset) params.append("offset", options.offset.toString());

      const res = await protectedFetch(`/api/receipts?${params.toString()}`, {
        credentials: "include",
      });
      await throwIfResNotOk(res);

      return res.json() as Promise<{
        success: true;
        data: ReceiptDto[];
        pagination: { total: number; limit: number; offset: number };
      }>;
    },
  });
}

export function useReceipt(id: string) {
  return useQuery({
    queryKey: receiptKeys.detail(id),
    queryFn: async () => {
      const res = await protectedFetch(`/api/receipts/${id}`, {
        credentials: "include",
      });
      await throwIfResNotOk(res);

      return res.json() as Promise<{ success: true; data: ReceiptDto }>;
    },
    enabled: !!id,
  });
}

export function useUploadReceipt() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (vars: { file: File; idempotencyKey?: string }) => {
      const formData = new FormData();
      formData.append("file", vars.file);

      try {
        return await apiCall<{
          success: true;
          data: {
            receiptId: string;
            isDuplicate: boolean;
            duplicateOf?: string;
          };
        }>("/receipts/upload", {
          method: "POST",
          body: formData,
          headers: vars.idempotencyKey
            ? { "x-idempotency-key": vars.idempotencyKey }
            : undefined,
        });
      } catch (err) {
        if ((err as RequestError).status === 401) {
          const error = new Error(
            "Please sign in to upload receipts."
          ) as RequestError;
          error.status = 401;
          throw error;
        }
        throw err;
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: receiptKeys.lists() });
      toast.success("Receipt uploaded successfully");
    },
    onError: (err) => {
      toastActionError("The receipt could not be uploaded.", err);
    },
  });
}

export const MAX_RECEIPT_OCR_TEXT_LENGTH = 10_000;
export const receiptOcrStoreMutationKey = ["receipts", "store-ocr"] as const;

export function useStoreOcrResults() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: receiptOcrStoreMutationKey,
    mutationFn: async (vars: {
      receiptId: string;
      ocrData: OcrExtractedData;
      confidence: number;
      rawText?: string;
      allowAutomaticMatch?: boolean;
      context?: ReceiptMutationContext;
    }) => {
      vars.context?.signal.throwIfAborted();
      const oversizedText = vars.rawText !== undefined && vars.rawText.length > MAX_RECEIPT_OCR_TEXT_LENGTH;
      return apiCall<{
        success: boolean;
        data: { autoMatched: boolean; canAutoCreate?: boolean; receiptScanId?: string };
      }>(
        `/receipts/${vars.receiptId}/ocr-results`,
        {
          method: "POST",
          body: JSON.stringify({
            ...vars.ocrData,
            confidence: vars.confidence,
            rawText: oversizedText ? undefined : vars.rawText,
            allowAutomaticMatch: !oversizedText && vars.allowAutomaticMatch === true,
          }),
          signal: vars.context?.signal,
        },
        true, false, vars.context?.operation,
      );
    },
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({
        queryKey: receiptKeys.detail(vars.receiptId),
      });
      queryClient.invalidateQueries({ queryKey: receiptKeys.lists() });
    },
  });
}

const receiptMatchAcknowledgement = z.object({
  success: z.literal(true),
  data: z.object({ matched: z.literal(true), receiptId: z.string(), transactionId: z.string() }),
});
const MATCH_UNCONFIRMED = "The receipt link could not be confirmed.";
const CHECK_RECEIPT_LINK = "Check the receipt and transaction before trying again.";

class UnconfirmedReceiptAction extends Error {
  constructor(readonly title: string, readonly guidance: string) {
    super(`${title} ${guidance}`);
  }
}

function isCurrentReceiptOperation(operation: OperationLifetime | null | undefined): boolean {
  return operation === captureOperationLifetime() && operation?.active !== false;
}

// Match the transaction report families refreshed by invalidateReportsForChange.
const matchReportTypes = new Set([
  "netWorth", "cashflow", "spending", "annual", "sankey", "income", "savingsRate", "transactions",
]);

async function refreshReceiptActionReads(queryClient: QueryClient, receiptId: string,
  operation: OperationLifetime | null | undefined, mayHaveLinked: boolean) {
  const reads: Array<{ queryKey: QueryKey }> = [
    { queryKey: receiptKeys.detail(receiptId) }, { queryKey: receiptKeys.lists() },
  ];
  // Linking adds the Receipt Import tag and may update the purchase's merchant and name.
  if (mayHaveLinked) reads.push({ queryKey: ["transactions"] }, { queryKey: tagKeys.all });
  // Invalidation alone can join a first GET that started before the write.
  const cancellations = reads.map(read => queryClient.cancelQueries(read));
  if (mayHaveLinked) cancellations.push(queryClient.cancelQueries({
    queryKey: reportKeys.all,
    predicate: ({ queryKey }) => typeof queryKey[1] === "string" && matchReportTypes.has(queryKey[1]),
  }));
  await Promise.all(cancellations);
  if (!isCurrentReceiptOperation(operation)) return;
  for (const read of reads) void queryClient.invalidateQueries(read);
  if (mayHaveLinked) invalidateReportsForChange(queryClient, "transaction");
}

async function refreshAfterConfirmedDelete(queryClient: QueryClient, receiptId: string,
  operation: OperationLifetime | null | undefined) {
  const detail = { queryKey: receiptKeys.detail(receiptId), exact: true };
  const lists = { queryKey: receiptKeys.lists() };
  await Promise.all([queryClient.cancelQueries(detail), queryClient.cancelQueries(lists)]);
  if (!isCurrentReceiptOperation(operation)) return;
  // Keep an observed query until its dialog closes so a render cannot recreate an empty query and fetch it.
  queryClient.removeQueries({ ...detail, predicate: query => query.getObserversCount() === 0 });
  void queryClient.invalidateQueries({ ...detail, refetchType: "none" });
  void queryClient.invalidateQueries(lists);
}

async function confirmReceiptAction<T>(endpoint: string, options: RequestInit, operation: OperationLifetime | null,
  acknowledge: (response: unknown) => T | undefined, unconfirmed: readonly [string, string]) {
  if (!isCurrentReceiptOperation(operation)) throw new StaleOperationError();
  let dispatched = false;
  let response: unknown;
  try {
    response = await apiCall<unknown>(endpoint, options, true, false, operation, phase => { dispatched = phase === "send"; });
  } catch (error) {
    if (!isCurrentReceiptOperation(operation)) throw new StaleOperationError();
    const status = (error as RequestError | null)?.status;
    const definiteRefusal = status !== undefined && status !== 408 && (status < 500 || status >= 600);
    if (!dispatched || definiteRefusal) throw error;
    // A timeout, server error or lost response can occur after the write commits.
    throw new UnconfirmedReceiptAction(...unconfirmed);
  }
  if (!isCurrentReceiptOperation(operation)) throw new StaleOperationError();
  const confirmed = acknowledge(response);
  if (confirmed === undefined) throw new UnconfirmedReceiptAction(...unconfirmed);
  return confirmed;
}

export function useMatchReceipt() {
  const queryClient = useQueryClient();

  return useMutation({
    retry: false,
    meta: { suppressErrorToast: true },
    onMutate: captureOperationLifetime,
    mutationFn: (vars: { receiptId: string; transactionId: string }) => confirmReceiptAction(
      `/receipts/${vars.receiptId}/match`, { method: "POST", body: JSON.stringify({ transactionId: vars.transactionId }) },
      captureOperationLifetime(), response => {
        const confirmed = receiptMatchAcknowledgement.safeParse(response);
        if (confirmed.success && confirmed.data.data.receiptId === vars.receiptId &&
            confirmed.data.data.transactionId === vars.transactionId) return confirmed.data;
      }, [MATCH_UNCONFIRMED, CHECK_RECEIPT_LINK],
    ),
    onSuccess: async (_, vars, operation) => {
      if (!isCurrentReceiptOperation(operation)) throw new StaleOperationError();
      await refreshReceiptActionReads(queryClient, vars.receiptId, operation, true);
      if (!isCurrentReceiptOperation(operation)) throw new StaleOperationError();
      toast.success("Receipt matched to transaction");
    },
    onError: async (err, vars, operation) => {
      if (!isCurrentReceiptOperation(operation) || err instanceof StaleOperationError) return;
      if (err instanceof UnconfirmedReceiptAction) {
        await refreshReceiptActionReads(queryClient, vars.receiptId, operation, true);
        if (isCurrentReceiptOperation(operation)) toastActionError(MATCH_UNCONFIRMED, err, CHECK_RECEIPT_LINK);
        return;
      }
      toastActionError("The receipt could not be matched.", err);
    },
  });
}

export function useCreateTransactionFromReceipt() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (vars: {
      receiptId: string;
      data: {
        accountId: string;
        name: string;
        amount: string;
        date: string;
        categoryId?: string;
        notes?: string;
      } & ReceiptTransactionAction;
      context?: ReceiptMutationContext;
    }) => {
      vars.context?.signal.throwIfAborted();
      return apiCall<{ success: boolean; data: unknown }>(
        `/receipts/${vars.receiptId}/create-transaction`,
        {
          method: "POST",
          body: JSON.stringify(vars.data),
          signal: vars.context?.signal,
        },
        true, false, vars.context?.operation,
      );
    },
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({
        queryKey: receiptKeys.detail(vars.receiptId),
      });
      queryClient.invalidateQueries({ queryKey: receiptKeys.lists() });
      // The posting moves a balance and budgets, as an ordinary new transaction does.
      queryClient.invalidateQueries({ queryKey: ["transactions"] });
      queryClient.invalidateQueries({ queryKey: accountKeys.all });
      queryClient.invalidateQueries({ queryKey: ["budgets"] });
      queryClient.invalidateQueries({ queryKey: ["categories"] });
      invalidateReportsForChange(queryClient, "transaction");
      if (isCurrentMutation(vars.context)) toast.success("Transaction created from receipt");
    },
    onError: (err, vars) => {
      if (isCurrentMutation(vars.context)) toastActionError("The transaction could not be created from this receipt.", err);
    },
  });
}

const retryMatchAcknowledgement = z.object({
  success: z.literal(true),
  data: z.discriminatedUnion("matched", [
    z.object({ matched: z.literal(true), transactionId: z.string().uuid() }).strict(),
    z.object({ matched: z.literal(false), transactionId: z.null() }).strict(),
  ]),
}).strict();

const deleteReceiptAcknowledgement = z.object({
  success: z.literal(true),
  data: z.object({ deleted: z.literal(true), id: z.string() }).strict(),
}).strict();

function useReceiptLifecycleAction<T>(action: {
  method: "POST" | "DELETE";
  path: (receiptId: string) => string;
  acknowledge: (response: unknown, receiptId: string) => T | undefined;
  mayHaveLinked: (confirmed?: T) => boolean;
  notify: (confirmed: T) => void;
  unconfirmed: readonly [string, string];
  refusal: string;
}) {
  const queryClient = useQueryClient();
  const operation = captureOperationLifetime();
  return useMutation({
    networkMode: "always",
    retry: false,
    meta: { suppressErrorToast: true },
    onMutate: () => operation,
    mutationFn: (receiptId: string) => confirmReceiptAction(action.path(receiptId), { method: action.method }, operation,
      response => action.acknowledge(response, receiptId), action.unconfirmed),
    onSuccess: async (confirmed, receiptId, startedBy) => {
      if (!isCurrentReceiptOperation(startedBy)) throw new StaleOperationError();
      if (action.method === "DELETE") await refreshAfterConfirmedDelete(queryClient, receiptId, startedBy);
      else await refreshReceiptActionReads(queryClient, receiptId, startedBy, action.mayHaveLinked(confirmed));
      if (!isCurrentReceiptOperation(startedBy)) throw new StaleOperationError();
      action.notify(confirmed);
    },
    onError: async (error, receiptId, startedBy) => {
      if (!isCurrentReceiptOperation(startedBy) || error instanceof StaleOperationError) return;
      if (error instanceof UnconfirmedReceiptAction) {
        await refreshReceiptActionReads(queryClient, receiptId, startedBy, action.mayHaveLinked());
        if (isCurrentReceiptOperation(startedBy)) toastActionError(error.title, error, error.guidance);
        return;
      }
      toastActionError(action.refusal, error);
    },
  });
}

export function useRetryMatch() {
  return useReceiptLifecycleAction<z.infer<typeof retryMatchAcknowledgement>>({
    method: "POST",
    path: id => `/receipts/${id}/retry-match`,
    acknowledge: response => {
      const confirmed = retryMatchAcknowledgement.safeParse(response);
      return confirmed.success ? confirmed.data : undefined;
    },
    mayHaveLinked: confirmed => confirmed?.data.matched ?? true,
    notify: ({ data }) => {
      if (data.matched) toast.success("Receipt matched to transaction");
      else toast.info("This attempt did not match the receipt.");
    },
    unconfirmed: ["The matching result could not be confirmed.", CHECK_RECEIPT_LINK],
    refusal: "The receipt could not be matched.",
  });
}

export function useDeleteReceipt() {
  return useReceiptLifecycleAction<z.infer<typeof deleteReceiptAcknowledgement>>({
    method: "DELETE",
    path: id => `/receipts/${id}`,
    acknowledge: (response, id) => {
      const confirmed = deleteReceiptAcknowledgement.safeParse(response);
      if (confirmed.success && confirmed.data.data.id === id) return confirmed.data;
    },
    mayHaveLinked: () => false,
    notify: () => { toast.success("Receipt deleted"); },
    unconfirmed: ["The receipt deletion could not be confirmed.", "Check the receipt list before trying again."],
    refusal: "The receipt could not be deleted.",
  });
}
