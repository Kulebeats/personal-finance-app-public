import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { z } from "zod";
import { useAccounts, accountKeys } from "@/hooks/useAccounts";
import { useReceipt, receiptKeys } from "@/hooks/useReceipts";
import { isHouseholdActionOnline } from "@/hooks/household-action-online";
import type { HttpError } from "@/lib/queryClient";
import { Button } from "../ui/button";

const receiptSchema = z.object({
  success: z.literal(true),
  data: z.object({
    id: z.string(), originalFilename: z.string(), size: z.number().nonnegative(),
    imageUrl: z.string(), ocrStatus: z.string(), matchStatus: z.string(),
    matchedTransactionId: z.string().nullable(), ocrConfidence: z.string().nullable(),
    ocrProcessedAt: z.string().datetime({ offset: true }).nullable(),
    // Legacy OCR values may need correction. Check their types without requiring a usable total or date.
    ocrData: z.object({
      merchantName: z.string().optional(), date: z.string().optional(), amount: z.string().optional(),
      tax: z.string().optional(), currency: z.string().optional(),
    }).nullable(),
  }),
});

const accountsSchema = z.array(z.object({ id: z.string().min(1), name: z.string(), currency: z.string().min(1) }))
  .refine(accounts => new Set(accounts.map(account => account.id)).size === accounts.length);

type DetailQuery = Pick<ReturnType<typeof useReceipt>, "data" | "error" | "status" | "fetchStatus" | "isLoading" |
  "isPending" | "isPlaceholderData" | "isError" | "refetch">;
export type ReceiptReadState = "loading" | "paused" | "error" | "missing" | "ready";

function useRead<T>(query: Omit<DetailQuery, "data" | "refetch"> & {
  data: unknown;
  refetch?: (options?: { cancelRefetch?: boolean }) => unknown;
}, key: QueryKey, value: T | undefined, online: boolean) {
  const client = useQueryClient();
  const previous = useRef<T | undefined>(undefined);
  const withheldAt = useRef<number | undefined>(undefined);
  const snapshot = client.getQueryState(key);
  const revision = snapshot?.dataUpdateCount;
  const needsFreshRead = revision !== undefined && withheldAt.current === revision;
  const paused = !online || query.fetchStatus === "paused";
  const failed = query.isError || !!query.error;
  const pending = query.isPending || query.isLoading || query.isPlaceholderData;
  const status = (query.error as HttpError | null)?.status;
  const transient = status === undefined ? query.error instanceof TypeError
    : status === 408 || status === 429 || (status >= 500 && status < 600);
  const discard = failed ? !transient : !pending && value === undefined;
  const state: ReceiptReadState = failed && status === 404 ? "missing" : paused ? "paused"
    : query.fetchStatus === "fetching" && (pending || failed || discard || needsFreshRead) ? "loading"
    : failed || discard ? "error" : pending || needsFreshRead ? "loading" : "ready";
  const refetch = query.refetch;

  useLayoutEffect(() => {
    if (discard) previous.current = undefined;
    else if (state === "ready") previous.current = value;
    if (paused || failed || discard || query.isPlaceholderData) withheldAt.current = revision;
  }, [discard, state, value, paused, failed, query.isPlaceholderData, revision]);

  useEffect(() => {
    // A fresh cached query might remain idle on reconnect. Recheck its authority before using it again.
    if (state === "loading" && needsFreshRead && query.fetchStatus === "idle") {
      void refetch?.({ cancelRefetch: false });
    }
  }, [state, needsFreshRead, query.fetchStatus, refetch]);

  const canWrite = state === "ready" && (query.fetchStatus === "idle" || query.fetchStatus === undefined) && !snapshot?.isInvalidated;
  const isCurrent = () => {
    if (!canWrite || !isHouseholdActionOnline()) return false;
    const latest = client.getQueryState(key);
    if (!latest) return query.status === undefined;
    return latest.status === "success" && latest.fetchStatus === "idle" && !latest.isInvalidated &&
      latest.data === query.data && latest.dataUpdateCount !== withheldAt.current;
  };
  return {
    state, current: state === "ready" ? value : undefined,
    retained: discard ? undefined : state === "ready" ? value : previous.current,
    canWrite, isCurrent, retry: () => { void refetch?.({ cancelRefetch: false }); },
  };
}

export function useReceiptDetailReads(receiptId: string, online: boolean) {
  const detailQuery = useReceipt(receiptId);
  const accountsQuery = useAccounts();
  const receipt = useMemo(() => {
    const parsed = receiptSchema.safeParse(detailQuery.data);
    if (parsed.success && parsed.data.data.id === receiptId &&
        parsed.data.data.imageUrl === `/api/receipts/${receiptId}/ocr-image`) return parsed.data.data;
  }, [detailQuery.data, receiptId]);
  const accounts = useMemo(() => {
    const parsed = accountsSchema.safeParse(accountsQuery.data);
    return parsed.success ? parsed.data : undefined;
  }, [accountsQuery.data]);
  const detail = useRead(detailQuery, receiptKeys.detail(receiptId), receipt, online);
  const accountRead = useRead(accountsQuery, accountKeys.list(), accounts, online);
  return { detail, accountRead };
}

export function ReceiptReadFeedback({ resource, state, onRetry }: {
  resource: "receipt details" | "accounts";
  state: ReceiptReadState;
  onRetry: () => void;
}) {
  if (state === "ready") return null;
  if (state === "loading") return (
    <p role="status" className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading {resource}...
    </p>
  );
  if (state === "paused") return <p role="status" className="p-4 text-sm text-muted-foreground">Connect to the internet to load {resource}.</p>;
  if (state === "missing" && resource === "receipt details") return <p role="status" className="p-4 text-sm text-muted-foreground">Receipt not found</p>;
  return (
    <div className="space-y-2 p-4 text-sm text-muted-foreground">
      <p role="alert">{resource === "receipt details" ? "Receipt details could not be loaded." : "Accounts could not be loaded."}</p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>Retry {resource}</Button>
    </div>
  );
}
