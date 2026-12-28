import { eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { readExplicitReceiptTotal } from "@shared/receipt-total";
import { userPreferences, users, type OcrExtractedData, type PendingReceipt } from "@shared/schema";
import type { TransactionType } from "../../utils/withTransaction";
import { normalizeMerchantName } from "../merchantRecognition";

export type AutomaticTotal = { amount: string; currency: string; confidence: number; scanId: string };
export type AutomaticReceiptTerms = AutomaticTotal & { date: string };
export type OcrMatchObservation = Pick<PendingReceipt, "ocrData" | "ocrProcessedAt">;
export type StoredReceiptOcr = OcrExtractedData & {
  explicitReceiptCurrency?: string;
  verifiedAutomaticTotal?: AutomaticTotal;
};

// Canonical decimal comparison without rounding or losing a cent in a conversion to Number.
export function normalizeReceiptAmount(amount: string | undefined): string | undefined {
  const parts = amount?.match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!parts) return undefined;
  return `${parts[1].replace(/^0+(?=\d)/, "")}.${(parts[2] ?? "").padEnd(2, "0")}`;
}

export function readReceiptSourceTotal(rawText: string | undefined) {
  return rawText && rawText.length <= 10_000 ? readExplicitReceiptTotal(rawText) : undefined;
}

export function proveAutomaticTotal(
  ocr: OcrExtractedData, total: ReturnType<typeof readReceiptSourceTotal>, confidence: number,
): AutomaticTotal | undefined {
  if (!total || !ocr.date || !ocr.merchantName || !normalizeMerchantName(ocr.merchantName) || !isOcrConfidence(confidence) ||
    total.amount !== normalizeReceiptAmount(ocr.amount) || total.currency !== ocr.currency) return undefined;
  return { ...total, confidence, scanId: randomUUID() };
}

function isOcrConfidence(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function readAutomaticReceiptTerms(receipt: PendingReceipt, userId: string): AutomaticReceiptTerms | undefined {
  if (receipt.uploadedBy !== userId || receipt.ocrStatus !== "completed") return undefined;
  const ocr: StoredReceiptOcr | null = receipt.ocrData;
  const proof = ocr?.verifiedAutomaticTotal;
  const confidence = receipt.ocrConfidence?.trim();
  if (!ocr?.date || !proof?.scanId || !confidence || !isOcrConfidence(Number(confidence)) ||
    !isOcrConfidence(proof.confidence) || proof.amount !== normalizeReceiptAmount(ocr.amount) ||
    proof.currency !== ocr.currency || proof.currency !== ocr.explicitReceiptCurrency) return undefined;
  return { ...proof, confidence: Math.min(proof.confidence, Number(confidence)), date: ocr.date };
}

export function readStoredReceiptCurrency(ocr: StoredReceiptOcr | null): string | undefined {
  return ocr?.explicitReceiptCurrency;
}

export function sameReceiptOcr(observed: OcrMatchObservation, locked: OcrMatchObservation): boolean {
  return isDeepStrictEqual(observed.ocrData, locked.ocrData) && isDeepStrictEqual(observed.ocrProcessedAt, locked.ocrProcessedAt);
}

export function automaticReceiptMerchantMatches(merchant: string | undefined, postingName: string): boolean {
  const normalized = merchant && normalizeMerchantName(merchant);
  return !!normalized && normalized === normalizeMerchantName(postingName);
}

export async function lockAutomaticReceiptConsent(tx: TransactionType, userId: string, confidence: number): Promise<boolean> {
  // Personal preference changes lock the user first. Keep that order before the
  // audit/posting FK checks, and hold consent stable through the receipt write.
  const [user] = await tx.select({ erasedAt: users.erasedAt }).from(users).where(eq(users.id, userId)).for("key share");
  if (!user || user.erasedAt || !isOcrConfidence(confidence)) return false;
  const [prefs] = await tx.select({
    autoCreate: userPreferences.autoCreateFromReceipt,
    requireReview: userPreferences.requireOcrReview,
    threshold: userPreferences.ocrConfidenceThreshold,
  }).from(userPreferences).where(eq(userPreferences.userId, userId)).for("share");
  const threshold = prefs?.threshold;
  return prefs?.autoCreate === true && prefs.requireReview === false && threshold != null &&
    Number.isInteger(threshold) && isOcrConfidence(threshold) && confidence >= threshold;
}
