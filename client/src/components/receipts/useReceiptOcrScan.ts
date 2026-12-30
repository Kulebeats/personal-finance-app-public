import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useIsMutating, useQueryClient, type MutationFilters } from "@tanstack/react-query";
import { isValid, parseISO } from "date-fns";
import { toast } from "sonner";
import type { OcrExtractedData } from "@shared/schema";
import { readExplicitReceiptTotal } from "@shared/receipt-total";
import { useOcrProcessor } from "@/hooks/useOcrProcessor";
import {
  MAX_RECEIPT_OCR_TEXT_LENGTH,
  receiptOcrStoreMutationKey,
  useCreateTransactionFromReceipt,
  useStoreOcrResults,
} from "@/hooks/useReceipts";
import { toastActionError } from "@/lib/actionErrorToast";
import { parseMoneyInputDecimal } from "@/lib/money";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { reportProtectedMediaError, withProtectedBlob } from "@/lib/protected-media";

interface ReceiptOcrOptions {
  receiptId: string;
  imageUrl?: string;
  selectedAccountId?: string;
  accountCurrency?: string;
  alreadyLinked: boolean;
  reviewDirty: boolean;
  autoCreate?: boolean;
  requireReview?: boolean;
  confidenceThreshold?: number;
}

export function useReceiptOcrScan({
  receiptId, imageUrl, selectedAccountId, accountCurrency, alreadyLinked, reviewDirty,
  autoCreate, requireReview, confidenceThreshold,
}: ReceiptOcrOptions) {
  const scan = useRef<AbortController | null>(null);
  const scanWork = useRef<AbortController | null>(null);
  const [scanPending, setScanPending] = useState(false);
  const queryClient = useQueryClient();
  const storeOcr = useStoreOcrResults();
  // A superseded OCR store may still settle after the newest store has completed.
  const storeFilter: MutationFilters = {
    mutationKey: receiptOcrStoreMutationKey,
    exact: true,
    predicate: ({ state }) => (state.variables as { receiptId?: string } | undefined)?.receiptId === receiptId,
  };
  const storePending = useIsMutating(storeFilter) > 0;
  const createTransaction = useCreateTransactionFromReceipt();
  const { processImage, cancelProcessing, isProcessing, status } = useOcrProcessor({
    onError: (error) => toast.error("OCR failed: " + error),
  });

  const abortScan = useCallback(() => {
    scan.current?.abort();
    scan.current = null;
    if (scanWork.current) {
      scanWork.current = null;
      setScanPending(false);
    }
  }, []);

  // An intervening context change retires the attempt even when the prior values return.
  useLayoutEffect(() => {
    cancelProcessing();
    return abortScan;
  }, [abortScan, cancelProcessing, receiptId, imageUrl, alreadyLinked, selectedAccountId, accountCurrency,
    autoCreate, requireReview, confidenceThreshold, reviewDirty]);

  const cancelScan = () => {
    abortScan();
    cancelProcessing();
  };

  const runScan = () => {
    if (!imageUrl || createTransaction.isPending) return;
    cancelScan();

    const controller = new AbortController();
    scan.current = controller;
    scanWork.current = controller;
    setScanPending(true);
    let storing = false;
    let creating = false;
    const finishScanWork = () => {
      if (scanWork.current !== controller) return;
      scanWork.current = null;
      setScanPending(false);
    };
    const operation = captureOperationLifetime();
    const isCurrent = () => scan.current === controller &&
      !controller.signal.aborted && operation === captureOperationLifetime() && operation?.active !== false;
    const context = { operation, signal: controller.signal };

    const saveScan = (data: OcrExtractedData, confidence: number, rawText: string) => {
      if (!isCurrent()) return;
      const proof = rawText.length <= MAX_RECEIPT_OCR_TEXT_LENGTH ? readExplicitReceiptTotal(rawText) : undefined;
      const hasConfidence = typeof confidenceThreshold === "number" &&
        Number.isFinite(confidence) && confidence >= confidenceThreshold;
      const hasProvedAmount = proof && proof.currency === accountCurrency && proof.currency === data.currency &&
        parseMoneyInputDecimal(data.amount)?.equals(proof.amount);
      const { amount, date, merchantName } = data;
      const automaticTransaction = !alreadyLinked && !reviewDirty && autoCreate === true && requireReview === false && hasConfidence &&
        proof && hasProvedAmount && selectedAccountId && merchantName && amount && date &&
        /^\d{4}-\d{2}-\d{2}$/.test(date) && isValid(parseISO(date))
        ? {
            accountId: selectedAccountId,
            name: merchantName,
            amount,
            date,
            notes: "Created from receipt scan",
            receiptAction: "automatic" as const,
            receiptCurrency: proof.currency,
          }
        : undefined;

      storing = true;
      storeOcr.mutate({
        receiptId, ocrData: data, confidence, rawText, allowAutomaticMatch: !!automaticTransaction, context,
      }, {
        onSuccess: (saved) => {
          if (!isCurrent()) return;
          if (saved?.success !== true) {
            toast.error("The scanned details could not be saved.");
            return;
          }
          toast.success("OCR processing complete");
          const receiptScanId = saved.data?.receiptScanId;
          if (automaticTransaction && saved.data?.autoMatched === false && saved.data.canAutoCreate === true &&
            typeof receiptScanId === "string" && receiptScanId.length > 0) {
            creating = true;
            createTransaction.mutate({ receiptId, context, data: { ...automaticTransaction, receiptScanId } }, {
              onSettled: finishScanWork,
            });
          }
        },
        onError: (error) => {
          if (isCurrent()) toastActionError("The scanned details could not be saved.", error);
        },
        onSettled: () => { if (!creating) finishScanWork(); },
      });
    };

    void withProtectedBlob(imageUrl, async (objectUrl) => {
      if (!isCurrent()) return;
      await processImage(objectUrl, { operation, isCurrent, onSuccess: saveScan });
    }, operation).catch((error) => {
      if (isCurrent()) reportProtectedMediaError(error);
    }).finally(() => { if (!storing) finishScanWork(); });
  };

  return {
    runScan, cancelScan, isProcessing, status, createTransaction,
    scanPending: scanPending || storePending,
    hasScanPending: () => scanWork.current !== null || queryClient.isMutating(storeFilter) > 0,
  };
}
