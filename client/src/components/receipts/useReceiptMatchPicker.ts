import { useLayoutEffect, useMemo, useState, type ComponentProps } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { addDays, format, isValid, parseISO, subDays } from "date-fns";
import { transactionKeys, useTransactions } from "@/hooks/useTransactions";
import { readReceiptMatchTransactions } from "./receiptMatchTransactions";
import type { ReceiptMatchTab } from "./ReceiptMatchTab";

type PickerProps = Omit<ComponentProps<typeof ReceiptMatchTab>, "canMatch" | "onMatchTransaction" |
  "isMatching" | "receiptAmount" | "receiptCurrency">;

export function useReceiptMatchPicker(date: string | undefined, currency: string | undefined,
  enabled: boolean, canSelect: boolean, online: boolean) {
  const client = useQueryClient();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const transactionDateRange = useMemo(() => {
    const ocrDate = date ? parseISO(date) : undefined;
    const baseDate = ocrDate && isValid(ocrDate) ? ocrDate : new Date();
    return { startDate: format(subDays(baseDate, 14), "yyyy-MM-dd"), endDate: format(addDays(baseDate, 14), "yyyy-MM-dd") };
  }, [date]);
  const params = { ...transactionDateRange, limit: 100 };
  const { data, fetchStatus, isPending, isPlaceholderData, isError, refetch } = useTransactions(params, { enabled });
  const page = useMemo(() => readReceiptMatchTransactions(data?.transactions), [data]);
  const transactionRead: "paused" | "loading" | "unavailable" | "ready" = !online || fetchStatus === "paused" ? "paused"
    : fetchStatus === "fetching" || isPending || isPlaceholderData ? "loading"
    : isError || !page ? "unavailable" : "ready";
  const currentPage = transactionRead === "ready" ? page : undefined;
  const query = searchQuery.trim().toLowerCase();
  const filteredTransactions = (currentPage?.transactions ?? []).filter((row) =>
    row.name.toLowerCase().includes(query) || row.originalName?.toLowerCase().includes(query));
  const selected = canSelect ? filteredTransactions.find(row => row.id === selectedId &&
    (!currency || row.amount.currency === currency)) : undefined;
  const refreshing = transactionRead === "loading" && !isPlaceholderData && !isPending && !isError;
  useLayoutEffect(() => {
    if (selectedId && !selected && (!canSelect || !refreshing)) setSelectedId(null);
  }, [selectedId, selected, canSelect, refreshing]);

  const isCurrent = () => {
    const current = client.getQueryState(transactionKeys.list(params));
    return current?.status === "success" && current.fetchStatus === "idle" && !current.isInvalidated && current.data === data;
  };
  return {
    selected, isCurrent, clearSelection: () => setSelectedId(null),
    props: {
      searchQuery, onSearchQueryChange: setSearchQuery, transactionDateRange, transactionRead,
      onRetryTransactions: () => { void refetch({ cancelRefetch: false }); },
      hasTransactions: !!currentPage?.transactions.length,
      hasUnknownCurrency: currentPage?.hasUnknownCurrency === true,
      hasMoreTransactions: transactionRead === "ready" && data?.pagination?.hasNext === true,
      filteredTransactions, selectedTransactionId: selected?.id ?? null,
      onToggleTransaction: (id: string) => setSelectedId(current => current === id ? null : id),
    } satisfies PickerProps,
  };
}
