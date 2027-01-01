import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { Dialog, DialogContent } from "../ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { useDeleteReceipt, useMatchReceipt, useRetryMatch } from "../../hooks/useReceipts";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { toast } from "sonner";
import type { OcrExtractedData } from "@shared/schema";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { useUserPreferences } from "../../hooks/use-settings";
import { ReceiptReadFeedback, useReceiptDetailReads } from "./receiptDetailReads";
import { ReceiptDetailHeader } from "./ReceiptDetailHeader";
import { ReceiptImagePanel } from "./ReceiptImagePanel";
import { ReceiptDetailsTab } from "./ReceiptDetailsTab";
import { ReceiptMatchTab } from "./ReceiptMatchTab";
import { useReceiptMatchPicker } from "./useReceiptMatchPicker";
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
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [reviewDirty, setReviewDirty] = useState(false);
  const [accountId, setAccountId] = useState("");
  const closed = useRef(false);
  const writeInFlight = useRef(false);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const { detail, accountRead } = useReceiptDetailReads(receiptId, online);
  const deleteReceipt = useDeleteReceipt();
  const matchReceipt = useMatchReceipt();
  const retryMatch = useRetryMatch();
  const preferencesQuery = useUserPreferences();

  const receipt = detail.retained;
  const draft = receipt?.ocrData;
  const receiptCurrency = draft?.currency?.trim().toUpperCase() || undefined;
  const alreadyLinked = receipt?.matchStatus === "matched" || !!receipt?.matchedTransactionId;
  const canAct = detail.canWrite;
  const canUseAccounts = canAct && accountRead.canWrite;
  // A routine refetch can run after OCR storage succeeds. Keep the active scan context until a read is withdrawn.
  const hasScanContext = detail.state === "ready" && accountRead.state === "ready";
  const mayAct = () => !closed.current && !writeInFlight.current && detail.isCurrent();
  const matchPicker = useReceiptMatchPicker(draft?.date, receiptCurrency, !!receipt, canAct && !alreadyLinked, online);
  const accounts = accountRead.current ?? [];
  const defaultAccountId = accounts[0]?.id;
  const selectedAccount = accounts.find((account) => account.id === accountId);
  const selectedAccountId = selectedAccount?.id;
  const accountCurrency = selectedAccount?.currency;
  const canPost = !!accountCurrency && (!receiptCurrency || receiptCurrency === accountCurrency);

  const userPrefs = preferencesQuery.isError || preferencesQuery.isPlaceholderData ? undefined : preferencesQuery.data;
  const { runScan, cancelScan, isProcessing: isOcrProcessing, status: ocrStatus, createTransaction, scanPending, hasScanPending } = useReceiptOcrScan({
    receiptId,
    imageUrl: hasScanContext ? receipt?.imageUrl : undefined,
    alreadyLinked,
    selectedAccountId,
    accountCurrency,
    autoCreate: userPrefs?.autoCreateFromReceipt,
    requireReview: userPrefs?.requireOcrReview,
    confidenceThreshold: userPrefs?.ocrConfidenceThreshold,
    reviewDirty,
  });

  const isWriting = deleteReceipt.isPending || matchReceipt.isPending || retryMatch.isPending || createTransaction.isPending;
  const showRetryMatching = !alreadyLinked && receipt?.ocrStatus === "completed" && !!draft;
  const canRetryMatching = canAct && showRetryMatching && !reviewDirty && !scanPending && !isWriting;
  const canDelete = canAct && !alreadyLinked && !isWriting;
  const canScan = canUseAccounts && !isWriting;
  const finishWrite = () => { writeInFlight.current = false; };

  useLayoutEffect(() => {
    closed.current = false;
    return () => { closed.current = true; };
  }, []);

  useLayoutEffect(() => {
    if (canUseAccounts && !accountId && defaultAccountId) setAccountId(defaultAccountId);
  }, [accountId, canUseAccounts, defaultAccountId]);
  useLayoutEffect(() => {
    if (!canDelete) setDeleteDialogOpen(false);
    if (!receipt) setReviewDirty(false);
  }, [canDelete, receipt]);

  const handleClose = (open: boolean) => {
    if (!open) {
      closed.current = true;
      cancelScan();
    }
    onOpenChange(open);
  };

  const handleAccountChange = (id: string) => {
    if (!accountRead.isCurrent()) return;
    cancelScan();
    matchPicker.clearSelection();
    setAccountId(id);
  };

  const handleMatchTransaction = () => {
    if (!mayAct() || !matchPicker.selected || !matchPicker.isCurrent() || isWriting) return;
    writeInFlight.current = true;
    cancelScan();
    const operation = captureOperationLifetime();
    matchReceipt.mutate(
      { receiptId, transactionId: matchPicker.selected.id },
      {
        onSuccess: () => {
          if (!closed.current && operation === captureOperationLifetime()) handleClose(false);
        },
        onSettled: finishWrite,
      },
    );
  };

  const handleRetryMatching = () => {
    if (!mayAct() || !canRetryMatching || hasScanPending()) return;
    writeInFlight.current = true;
    retryMatch.mutate(receiptId, { onSettled: finishWrite });
  };

  const handleRunOcr = () => {
    if (mayAct() && canScan && accountRead.isCurrent()) runScan();
  };

  const handleCreateTransaction = (data: OcrExtractedData) => {
    if (!mayAct() || !accountRead.isCurrent() || alreadyLinked || isWriting) return;
    if (!selectedAccountId || !canPost) {
      toast.error("Select an account with the receipt currency before creating a transaction.");
      return;
    }
    if (!data.amount || !/[1-9]/.test(data.amount) || !data.date) {
      toast.error("Enter the total and the date before creating a transaction.");
      return;
    }
    writeInFlight.current = true;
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
    }, { onSettled: finishWrite });
  };

  const handleDeleteConfirm = () => {
    if (!mayAct() || !canDelete) return;
    writeInFlight.current = true;
    cancelScan();
    const operation = captureOperationLifetime();
    deleteReceipt.mutate(receiptId, {
      onSuccess: () => {
        if (closed.current || operation !== captureOperationLifetime()) return;
        setDeleteDialogOpen(false);
        handleClose(false);
      },
      onSettled: finishWrite,
    });
  };

  return (
    <Dialog open onOpenChange={handleClose}>
      <DialogContent aria-describedby={undefined} className="max-w-4xl h-[85vh] flex flex-col p-0 gap-0">
        <ReceiptDetailHeader receipt={receipt} />

        <ReceiptReadFeedback resource="receipt details" state={detail.state} onRetry={detail.retry} />
        {receipt && (
          // A phone scrolls the picture, form and footer together; wider screens
          // keep the footer in view and scroll the form alone.
          <div className="flex-1 min-h-0 overflow-y-auto md:overflow-hidden flex flex-col md:flex-row">
            <ReceiptImagePanel
              receipt={receipt}
              onRunOcr={handleRunOcr}
              isOcrProcessing={isOcrProcessing}
              canScan={canScan}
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
                    accountsState={accountRead.state}
                    canSelectAccount={accountRead.canWrite}
                    onRetryAccounts={accountRead.retry}
                    canScan={canScan}
                    selectedAccountId={selectedAccountId ?? ""}
                    accountCurrency={accountCurrency}
                    receiptCurrency={receiptCurrency}
                    onAccountChange={handleAccountChange}
                    onReviewDirtyChange={setReviewDirty}
                    onRunOcr={handleRunOcr}
                    retryMatching={showRetryMatching ? { enabled: canRetryMatching, pending: retryMatch.isPending, run: handleRetryMatching } : undefined}
                    onCreateTransaction={handleCreateTransaction}
                  />
                </TabsContent>

                <TabsContent
                  value="match"
                  className="flex-1 p-6 overflow-hidden flex flex-col"
                >
                  <ReceiptMatchTab
                    {...matchPicker.props}
                    canMatch={canAct && !alreadyLinked && !isWriting}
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
                canPost={canUseAccounts && canPost && !alreadyLinked && !isWriting}
                canDelete={canDelete}
                onDelete={() => { if (mayAct() && canDelete) setDeleteDialogOpen(true); }}
                isCreatingTransaction={createTransaction.isPending}
              />
            </div>
          </div>
        )}
      </DialogContent>

      <ReceiptDeleteDialog
        open={deleteDialogOpen && canDelete}
        onOpenChange={setDeleteDialogOpen}
        onConfirm={handleDeleteConfirm}
        isDeleting={deleteReceipt.isPending}
      />
    </Dialog>
  );
}
