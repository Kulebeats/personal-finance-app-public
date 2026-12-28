import { randomUUID } from "node:crypto";
import { userPreferences } from "@shared/schema";
import { db } from "../../../db";
import type { StoredReceiptOcr } from "../../../services/receipt/automation";

export async function optInToReceiptAutomation(userId: string, threshold = 70): Promise<void> {
  const consent = { autoCreateFromReceipt: true, requireOcrReview: false, ocrConfidenceThreshold: threshold };
  await db.insert(userPreferences).values({ userId, ...consent })
    .onConflictDoUpdate({ target: userPreferences.userId, set: consent });
}

export function qualifiedOcr(amount: string, date: string, currency = "ZMW", confidence = 90) {
  return { amount, date, currency, confidence, allowAutomaticMatch: true, rawText: `TOTAL ${currency} ${amount}` };
}

export function queuedOcr(amount: string, date: string, currency = "ZMW", confidence = 90): StoredReceiptOcr {
  return { amount, date, currency, merchantName: "Synthetic merchant", explicitReceiptCurrency: currency,
    verifiedAutomaticTotal: { amount, currency, confidence, scanId: randomUUID() } };
}
