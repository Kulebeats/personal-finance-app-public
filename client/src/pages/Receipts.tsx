import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { Upload, Search, Loader2, Inbox } from "lucide-react";
import Layout from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ReceiptScanModal } from "@/components/receipts/ReceiptScanModal";
import { ReceiptDetailModal } from "@/components/receipts/ReceiptDetailModal";
import { receiptKeys, useReceipts } from "@/hooks/useReceipts";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import type { HttpError } from "@/lib/queryClient";
import { ReceiptCards, receiptCardSchema } from "./receipts/ReceiptCards";

const PAGE_SIZE = 50;
const FILTERS = [{ value: "all", label: "All" }, { value: "matched", label: "Matched" },
  { value: "pending", label: "Pending" }] as const;
type ReceiptFilter = (typeof FILTERS)[number]["value"];
type ReceiptRequest = { status: ReceiptFilter; search: string; offset: number };
type ReceiptSelection = { id: string; origin: "list" | "upload" };

const pageSchema = z.object({
  success: z.literal(true),
  data: z.array(receiptCardSchema).max(PAGE_SIZE),
  pagination: z.object({
    total: z.number().int().nonnegative().safe(),
    limit: z.literal(PAGE_SIZE),
    offset: z.number().int().nonnegative().safe(),
  }),
});

function listOptions({ status, search, offset }: ReceiptRequest) {
  return { status, search: search || undefined, limit: PAGE_SIZE, offset: offset || undefined };
}

function readPage(value: unknown, offset: number) {
  const parsed = pageSchema.safeParse(value);
  if (!parsed.success || parsed.data.pagination.offset !== offset) return undefined;
  const { data: rows, pagination } = parsed.data;
  const expectedCount = Math.min(PAGE_SIZE, Math.max(0, pagination.total - offset));
  if (rows.length !== expectedCount || new Set(rows.map(row => row.id)).size !== rows.length) return undefined;
  return parsed.data;
}

function isTransientListError(error: HttpError | null): boolean {
  const status = error?.status;
  if (status === undefined) return error instanceof TypeError;
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

export default function Receipts() {
  const queryClient = useQueryClient();
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [selectedReceipt, setSelectedReceipt] = useState<ReceiptSelection | null>(null);
  const [filter, setFilter] = useState<ReceiptFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const search = searchQuery.trim();
  const debouncedSearch = useDebouncedValue(search, 300);
  const waitingForSearch = search !== debouncedSearch;
  const [request, setRequest] = useState<ReceiptRequest>({ status: "all", search: "", offset: 0 });
  const selectRequest = useCallback((next: ReceiptRequest) => {
    const destination = { queryKey: receiptKeys.list(JSON.stringify(listOptions(next))), exact: true };
    // Cancel the destination's old read before the observer can join it. Keep navigation in the same turn.
    void queryClient.cancelQueries(destination);
    void queryClient.invalidateQueries({ ...destination, refetchType: "none" });
    setRequest(next);
  }, [queryClient]);
  // Commit filters and their first page together. Pending search input never queries an old search at offset zero.
  const filtersChanged = request.status !== filter || request.search !== debouncedSearch;
  useEffect(() => {
    if (!waitingForSearch && filtersChanged) selectRequest({ status: filter, search: debouncedSearch, offset: 0 });
  }, [waitingForSearch, filtersChanged, selectRequest, filter, debouncedSearch]);

  const query = useReceipts(listOptions(request));
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const offline = !online || query.fetchStatus === "paused";
  const cachedPage = query.isPlaceholderData ? undefined : readPage(query.data, request.offset);
  const page = query.isSuccess ? cachedPage : undefined;
  const moving = waitingForSearch || filtersChanged || query.isFetching || query.isPending || query.isPlaceholderData;
  const recoveryOffset = !offline && !moving && page && request.offset > 0 && page.data.length === 0
    ? Math.max(0, Math.floor((page.pagination.total - 1) / PAGE_SIZE) * PAGE_SIZE)
    : null;

  useEffect(() => {
    if (recoveryOffset !== null) selectRequest({ ...request, offset: recoveryOffset });
  }, [selectRequest, recoveryOffset, request]);

  // A transient failure can keep an open draft backed by the previous confirmed page.
  const detailPage = query.isError && isTransientListError(query.error) ? cachedPage : page;
  const selectionVisible = selectedReceipt?.origin === "upload" || (!waitingForSearch && !filtersChanged &&
    detailPage?.data.some(receipt => receipt.id === selectedReceipt?.id));
  useEffect(() => {
    if (selectedReceipt?.origin === "list" && !selectionVisible) setSelectedReceipt(null);
  }, [selectedReceipt, selectionVisible]);

  const clearListSelection = () => setSelectedReceipt(current => current?.origin === "list" ? null : current);
  const goToPage = (offset: number) => {
    clearListSelection();
    selectRequest({ ...request, offset });
  };
  const isUnfiltered = request.status === "all" && !request.search;

  return (
    <Layout>
      <div className="flex flex-col gap-6 p-6">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Receipts</h1>
            <p className="text-muted-foreground">
              Scan and organize your receipts to automatically match
              transactions.
            </p>
          </div>
          <Button onClick={() => setScanModalOpen(true)}>
            <Upload className="mr-2 h-4 w-4" />
            Scan Receipt
          </Button>
        </div>

        <Card>
          <CardHeader className="py-4 px-6 border-b flex flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-2 flex-1">
              <Search
                className="h-4 w-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                placeholder="Search receipts..."
                value={searchQuery}
                onChange={(e) => { setSearchQuery(e.target.value); clearListSelection(); }}
                maxLength={100}
                className="max-w-xs border-0 shadow-none focus-visible:ring-0"
                aria-label="Search receipts by merchant name or filename"
              />
            </div>
            <div className="flex items-center gap-2">
              {FILTERS.map(({ value, label }) => (
                <Button key={value} variant={filter === value ? "secondary" : "ghost"} size="sm"
                  aria-pressed={filter === value} onClick={() => { setFilter(value); clearListSelection(); }}>
                  {label}
                </Button>
              ))}
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {offline ? (
              <p className="p-6 text-muted-foreground" role="status">Connect to the internet to load receipts.</p>
            ) : moving || recoveryOffset !== null ? (
              <div
                className="flex items-center justify-center py-20"
                role="status"
                aria-live="polite"
              >
                <Loader2
                  className="h-8 w-8 animate-spin text-muted-foreground"
                  aria-hidden="true"
                />
                <span className="sr-only">Loading receipts...</span>
              </div>
            ) : !page ? (
              <div className="space-y-3 p-6">
                <p role="alert">Receipts could not be loaded.</p>
                <Button variant="outline" onClick={() => {
                  if (isHouseholdActionOnline()) void query.refetch({ cancelRefetch: false });
                }}>
                  Retry loading receipts
                </Button>
              </div>
            ) : page.data.length > 0 ? (
              <>
                <ReceiptCards receipts={page.data} onSelect={id => setSelectedReceipt({ id, origin: "list" })} />
                <nav aria-label="Receipt pages" className="flex flex-wrap items-center justify-between gap-3 border-t p-4">
                  <p className="text-sm text-muted-foreground" aria-live="polite">
                    Showing {request.offset + 1}–{request.offset + page.data.length} of {page.pagination.total} receipts
                  </p>
                  <div className="flex gap-2">
                    <Button variant="outline" disabled={request.offset === 0} onClick={() => goToPage(request.offset - PAGE_SIZE)}>
                      Previous
                    </Button>
                    <Button variant="outline" disabled={request.offset + PAGE_SIZE >= page.pagination.total}
                      onClick={() => goToPage(request.offset + PAGE_SIZE)}>
                      Next
                    </Button>
                  </div>
                </nav>
              </>
            ) : isUnfiltered ? (
              <EmptyState
                icon={Inbox}
                title="No receipts found"
                description="Upload your first receipt to start tracking expenses automatically."
                primaryAction={{
                  label: "Scan Receipt",
                  onClick: () => setScanModalOpen(true),
                }}
                testId="receipts-empty-state"
              />
            ) : (
              <p className="p-6 text-muted-foreground" role="status">No receipts match your search or filter.</p>
            )}
          </CardContent>
        </Card>
      </div>

      <ReceiptScanModal
        open={scanModalOpen}
        onOpenChange={setScanModalOpen}
        onUploadSuccess={(id) => setSelectedReceipt({ id, origin: "upload" })}
      />

      <ReceiptDetailModal
        receiptId={selectionVisible ? selectedReceipt?.id ?? null : null}
        onOpenChange={(open) => !open && setSelectedReceipt(null)}
      />
    </Layout>
  );
}
