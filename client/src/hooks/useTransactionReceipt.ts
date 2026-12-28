import { toastActionError } from "@/lib/actionErrorToast";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { withProtectedBlob, reportProtectedMediaError } from "@/lib/protected-media";
import { assertOperationLifetime, captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { toast } from "sonner";
import { useOcrProcessor } from "./useOcrProcessor";
import { useMatchReceipt, useStoreOcrResults } from "./useReceipts";
import type { OcrExtractedData } from "../lib/receiptParser";

export interface UseTransactionReceiptOptions {
  draftScope?: string | null;
  onAutofill?: (data: OcrExtractedData) => void;
  onSelectionChange?: () => void;
}

interface ReceiptAction {
  readonly receiptId: string;
  readonly operation: OperationLifetime | null;
}

export function useTransactionReceipt(options: UseTransactionReceiptOptions = {}) {
  const callbacks = useRef(options);
  useLayoutEffect(() => { callbacks.current = options; }, [options]);
  const { draftScope } = options;
  const [scopeRevision, advanceScope] = useState(0);
  const scope = useMemo(() => ({}), [draftScope, scopeRevision]);
  const currentScope = useRef<object | null>(scope);
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [linkedReceiptId, setLinkedReceiptIdState] = useState<string | null>(null);
  const linkedReceiptIdRef = useRef<string | null>(null);
  const actionRef = useRef<ReceiptAction | null>(null);
  const storeOcr = useStoreOcrResults();
  const matchReceipt = useMatchReceipt();
  const { processImage, cancelProcessing, isProcessing: isOcrProcessing } = useOcrProcessor({
    onError: error => toast.error(`OCR Failed: ${error}`),
  });

  useEffect(() => () => { currentScope.current = null; actionRef.current = null; linkedReceiptIdRef.current = null; }, []);

  const selectReceipt = useCallback((next: string | null) => {
    // Retire receipt purpose before any Blob prefetch or worker preparation.
    const previous = linkedReceiptIdRef.current;
    actionRef.current = null;
    linkedReceiptIdRef.current = next;
    cancelProcessing();
    setLinkedReceiptIdState(next);
    if (previous !== null) callbacks.current.onSelectionChange?.();
  }, [cancelProcessing]);

  useLayoutEffect(() => {
    currentScope.current = scope;
    if (linkedReceiptIdRef.current !== null) selectReceipt(null);
    setScanModalOpen(false);
  }, [scope, selectReceipt]);

  const clearReceipt = useCallback(() => {
    currentScope.current = null;
    selectReceipt(null);
    advanceScope(revision => revision + 1);
  }, [selectReceipt]);
  const assertReceiptAction = useCallback((action: ReceiptAction) => {
    assertOperationLifetime(action.operation);
    if (actionRef.current !== action || linkedReceiptIdRef.current !== action.receiptId) throw new StaleOperationError();
  }, []);

  const handleOcrSuccess = useCallback((action: ReceiptAction, data: OcrExtractedData, confidence: number, rawText: string) => {
    assertReceiptAction(action);
    storeOcr.mutate({ receiptId: action.receiptId, ocrData: data, confidence, rawText }, {
      onError: error => {
        if (actionRef.current === action) toastActionError("Failed to store OCR results", error);
      },
    });
    callbacks.current.onAutofill?.(data);
    toast.success("Receipt scanned.");
  }, [assertReceiptAction, storeOcr]);

  const handleReceiptUploadSuccess = useCallback((receiptId: string) => {
    if (draftScope === null || scope !== currentScope.current) return;
    selectReceipt(receiptId);
    const action: ReceiptAction = { receiptId, operation: captureOperationLifetime() };
    actionRef.current = action;
    void withProtectedBlob(`/api/receipts/${receiptId}/ocr-image`, async objectUrl => {
      assertReceiptAction(action);
      await processImage(objectUrl, {
        operation: action.operation,
        isCurrent: () => actionRef.current === action && linkedReceiptIdRef.current === action.receiptId,
        onSuccess: (data, confidence, rawText) => handleOcrSuccess(action, data, confidence, rawText),
      });
    }, action.operation).catch(reportProtectedMediaError);
  }, [assertReceiptAction, draftScope, handleOcrSuccess, processImage, scope, selectReceipt]);

  const linkReceiptToTransaction = useCallback(async (transactionId: string) => {
    const receiptId = linkedReceiptIdRef.current;
    const action = actionRef.current;
    if (!receiptId) return;
    try {
      await matchReceipt.mutateAsync({ receiptId, transactionId });
    } catch (error) {
      if (actionRef.current === action && linkedReceiptIdRef.current === receiptId) {
        console.error("Failed to match receipt:", error);
        toast.error("Transaction created but failed to link receipt");
      }
    } finally {
      if (actionRef.current === action && linkedReceiptIdRef.current === receiptId) clearReceipt();
    }
  }, [clearReceipt, matchReceipt]);

  const captureReceiptLink = useCallback(() => {
    const receiptId = linkedReceiptIdRef.current, action = actionRef.current, operation = captureOperationLifetime();
    if (!receiptId) return undefined;
    return async (transactionId: string) => {
      assertOperationLifetime(operation);
      await matchReceipt.mutateAsync({ receiptId, transactionId });
      assertOperationLifetime(operation);
      if (actionRef.current === action && linkedReceiptIdRef.current === receiptId) clearReceipt();
    };
  }, [clearReceipt, matchReceipt]);

  return { scanModalOpen, setScanModalOpen, linkedReceiptId, isOcrProcessing, handleReceiptUploadSuccess, linkReceiptToTransaction, captureReceiptLink, clearReceipt };
}
