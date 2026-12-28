import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { format, subDays, addDays, isValid, parseISO } from "date-fns";
import { Loader2 } from "lucide-react";

import { Dialog, DialogContent } from "../ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { useDeleteReceipt, useMatchReceipt, useReceipt } from "../../hooks/useReceipts";
import { useTransactions } from "../../hooks/useTransactions";
import { toast } from "sonner";
import type { OcrExtractedData } from "@shared/schema";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { useUserPreferences } from "../../hooks/use-settings";
import { useAccounts } from "@/hooks/useAccounts";
import { ReceiptDetailHeader } from "./ReceiptDetailHeader";
import { ReceiptImagePanel } from "./ReceiptImagePanel";
import { ReceiptDetailsTab } from "./ReceiptDetailsTab";
import { ReceiptMatchTab } from "./ReceiptMatchTab";
import { ReceiptFooter } from "./ReceiptFooter";
import { ReceiptDeleteDialog } from "./ReceiptDeleteDialog";
import { useReceiptOcrScan } from "./useReceiptOcrScan";

interface ReceiptDetailModalProps {
  receiptId: string | null;
  onOpenChange: (open: boolean) => void;
}

export function ReceiptDetailModal({ receiptId, onOpenChange }: ReceiptDetailModalProps) {
  return receiptId ? (
    <ReceiptDetail key={receiptId} receiptId={receiptId} onOpenChange={onOpenChange} />
  ) : null;
}

function ReceiptDetail({ receiptId, onOpenChange }: ReceiptDetailModalProps & { receiptId: string }) {
  const [activeTab, setActiveTab] = useState("details");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTransactionId, setSelectedTransactionId] = useState<string | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [reviewDirty, setReviewDirty] = useState(false);
  const [accountId, setAccountId] = useState("");
  const closed = useRef(false);
  const receiptQuery = useReceipt(receiptId);
  const deleteReceipt = useDeleteReceipt();
  const matchReceipt = useMatchReceipt();
  const accountsQuery = useAccounts();
  const preferencesQuery = useUserPreferences();

  const receiptData = receiptQuery.data;
  const receipt = !receiptQuery.isError && !receiptQuery.isPlaceholderData &&
    receiptData?.success === true && receiptData.data?.id === receiptId ? receiptData.data : undefined;
  const draft = receipt?.ocrData;
  const receiptCurrency = draft?.currency?.trim().toUpperCase() || undefined;
  const alreadyLinked = receipt?.matchStatus === "matched" || !!receipt?.matchedTransactionId;

  const accounts = accountsQuery.isError || accountsQuery.isPlaceholderData ? [] : accountsQuery.data ?? [];
  const accountsLoading = accountsQuery.isLoading;
  const defaultAccountId = accounts[0]?.id;
  const selectedAccount = accounts.find((account) => account.id === accountId);
  const selectedAccountId = selectedAccount?.id;
  const accountCurrency = selectedAccount?.currency;
  const canPost = !!accountCurrency && (!receiptCurrency || receiptCurrency === accountCurrency);

  const userPrefs = preferencesQuery.isError || preferencesQuery.isPlaceholderData ? undefined : preferencesQuery.data;
  const { runScan, cancelScan, isProcessing: isOcrProcessing, status: ocrStatus, createTransaction } = useReceiptOcrScan({
    receiptId,
    imageUrl: receipt?.imageUrl,
    alreadyLinked,
    selectedAccountId,
    accountCurrency,
    autoCreate: userPrefs?.autoCreateFromReceipt,
    requireReview: userPrefs?.requireOcrReview,
    confidenceThreshold: userPrefs?.ocrConfidenceThreshold,
    reviewDirty,
  });

  useLayoutEffect(() => {
    closed.current = false;
    return () => { closed.current = true; };
  }, []);

  useLayoutEffect(() => {
    if (!accountId && defaultAccountId) setAccountId(defaultAccountId);
  }, [accountId, defaultAccountId]);

  const handleClose = (open: boolean) => {
    if (!open) {
      closed.current = true;
      cancelScan();
    }
    onOpenChange(open);
  };

  const transactionDateRange = useMemo(() => {
    const ocrDate = draft?.date ? parseISO(draft.date) : undefined;
    const baseDate = ocrDate && isValid(ocrDate) ? ocrDate : new Date();
    return {
      startDate: format(subDays(baseDate, 14), "yyyy-MM-dd"),
      endDate: format(addDays(baseDate, 14), "yyyy-MM-dd"),
    };
  }, [draft?.date]);

  const transactionsQuery = useTransactions({
    startDate: transactionDateRange.startDate,
    endDate: transactionDateRange.endDate,
    limit: 100,
  });

  const filteredTransactions = useMemo(() => {
    if (transactionsQuery.isError || transactionsQuery.isPlaceholderData) return [];
    const transactions = transactionsQuery.data?.transactions ?? [];
    const query = searchQuery.trim().toLowerCase();
    return transactions.filter((transaction) => typeof transaction.amount?.amount === "string" &&
      !!transaction.amount.currency && (!query || transaction.name.toLowerCase().includes(query) ||
        transaction.originalName?.toLowerCase().includes(query)));
  }, [transactionsQuery.data, transactionsQuery.isError, transactionsQuery.isPlaceholderData, searchQuery]);

  const selectedTransaction = !alreadyLinked && !transactionsQuery.isLoading
    ? filteredTransactions.find((transaction) => transaction.id === selectedTransactionId &&
        (!receiptCurrency || transaction.amount.currency === receiptCurrency))
    : undefined;

  useLayoutEffect(() => {
    if (selectedTransactionId && !selectedTransaction) setSelectedTransactionId(null);
  }, [selectedTransactionId, selectedTransaction]);

  const handleAccountChange = (id: string) => {
    cancelScan();
    setSelectedTransactionId(null);
    setAccountId(id);
  };

  const handleMatchTransaction = () => {
    if (closed.current || !receipt || !selectedTransaction || matchReceipt.isPending || createTransaction.isPending) return;
    cancelScan();
    const operation = captureOperationLifetime();
    matchReceipt.mutate(
      { receiptId, transactionId: selectedTransaction.id },
      { onSuccess: () => {
        if (!closed.current && operation === captureOperationLifetime()) handleClose(false);
      } },
    );
  };

  const handleRunOcr = () => {
    if (!closed.current && !matchReceipt.isPending) runScan();
  };

  const handleCreateTransaction = (data: OcrExtractedData) => {
    if (closed.current || !receipt || alreadyLinked || createTransaction.isPending || matchReceipt.isPending) return;
    if (!selectedAccountId || !canPost) {
      toast.error("Select an account with the receipt currency before creating a transaction.");
      return;
    }
    if (!data.amount || !/[1-9]/.test(data.amount) || !data.date) {
      toast.error("Enter the total and the date before creating a transaction.");
      return;
    }
    cancelScan();
    createTransaction.mutate({
      receiptId,
      data: {
        accountId: selectedAccountId,
        name: data.merchantName || "Unknown Merchant",
        amount: data.amount,
        date: data.date,
        notes: "Created from receipt scan",
        receiptAction: "reviewed",
      },
    });
  };

  const handleDeleteConfirm = () => {
    if (closed.current) return;
    cancelScan();
    const operation = captureOperationLifetime();
    deleteReceipt.mutate(receiptId, {
      onSuccess: () => {
        if (closed.current || operation !== captureOperationLifetime()) return;
        setDeleteDialogOpen(false);
        handleClose(false);
      },
    });
  };

  return (
    <Dialog open onOpenChange={handleClose}>
      <DialogContent aria-describedby={undefined} className="max-w-4xl h-[85vh] flex flex-col p-0 gap-0">
        <ReceiptDetailHeader receipt={receipt} />

        {receiptQuery.isLoading ? (
          <div
            className="flex-1 flex items-center justify-center"
            role="status"
            aria-live="polite"
          >
            <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" aria-hidden="true" />
            <span className="sr-only">Loading receipt details...</span>
          </div>
        ) : receipt ? (
          // A phone scrolls the picture, form and footer together; wider screens
          // keep the footer in view and scroll the form alone.
          <div className="flex-1 min-h-0 overflow-y-auto md:overflow-hidden flex flex-col md:flex-row">
            <ReceiptImagePanel
              receipt={receipt}
              onRunOcr={handleRunOcr}
              isOcrProcessing={isOcrProcessing}
              ocrStatus={ocrStatus}
            />

            <div className="w-full md:w-1/2 shrink-0 md:min-h-0 flex flex-col bg-background">
              <Tabs
                value={activeTab}
                onValueChange={setActiveTab}
                className="flex-1 md:min-h-0 flex flex-col"
              >
                <div className="px-6 py-2 border-b">
                  <TabsList className="w-full grid grid-cols-2">
                    <TabsTrigger value="details">Extracted Data</TabsTrigger>
                    <TabsTrigger value="match">Match Transaction</TabsTrigger>
                  </TabsList>
                </div>

                <TabsContent
                  value="details"
                  forceMount
                  hidden={activeTab !== "details"}
                  className="flex-1 p-6 md:overflow-auto data-[state=inactive]:hidden"
                >
                  <ReceiptDetailsTab
                    receipt={receipt}
                    accounts={accounts}
                    accountsLoading={accountsLoading}
                    selectedAccountId={selectedAccountId ?? ""}
                    accountCurrency={accountCurrency}
                    receiptCurrency={receiptCurrency}
                    onAccountChange={handleAccountChange}
                    onReviewDirtyChange={setReviewDirty}
                    onRunOcr={handleRunOcr}
                    onCreateTransaction={handleCreateTransaction}
                  />
                </TabsContent>

                <TabsContent
                  value="match"
                  className="flex-1 p-6 overflow-hidden flex flex-col"
                >
                  <ReceiptMatchTab
                    searchQuery={searchQuery}
                    onSearchQueryChange={setSearchQuery}
                    transactionDateRange={transactionDateRange}
                    transactionsLoading={transactionsQuery.isLoading}
                    filteredTransactions={filteredTransactions}
                    selectedTransactionId={selectedTransaction?.id ?? null}
                    canMatch={!alreadyLinked && !createTransaction.isPending}
                    onToggleTransaction={(id) => setSelectedTransactionId((current) => current === id ? null : id)}
                    onMatchTransaction={handleMatchTransaction}
                    isMatching={matchReceipt.isPending}
                    receiptAmount={receipt.ocrData?.amount}
                    receiptCurrency={receiptCurrency}
                  />
                </TabsContent>
              </Tabs>

              <ReceiptFooter
                activeTab={activeTab}
                receipt={receipt}
                canPost={canPost && !alreadyLinked && !matchReceipt.isPending}
                onDelete={() => setDeleteDialogOpen(true)}
                isCreatingTransaction={createTransaction.isPending}
              />
            </div>
          </div>
        ) : (
          <div className="p-8 text-center text-muted-foreground">
            Receipt not found
          </div>
        )}
      </DialogContent>

      <ReceiptDeleteDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        onConfirm={handleDeleteConfirm}
        isDeleting={deleteReceipt.isPending}
      />
    </Dialog>
  );
}
