/**
 * Receipt Parser - Extract structured data from OCR text
 * This runs on client-side with Tesseract.js results
 *
 * Amounts extracted here are persisted (pending receipts → transactions), so
 * all monetary parsing goes through parseMoneyString (Decimal) rather than
 * raw float parsing.
 */

import type Decimal from "decimal.js";
import { parseMoneyString } from "./money";

export interface OcrExtractedData {
  merchantName?: string;
  amount?: string;
  date?: string;
  subtotal?: string;
  tax?: string;
  tip?: string;
  lineItems?: OcrLineItem[];
  rawText?: string;
  currency?: string;
  paymentMethod?: string;
}

export interface OcrLineItem {
  description: string;
  amount: string;
  quantity?: number;
  suggestedCategoryId?: string;
}

/** An amount after its label: optional K, ZMW or $, then digits with or without thousands commas. */
const AMOUNT = String.raw`(?:ZMW|K|\$)?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.?\d*)`;
const amountAfter = (label: string) => new RegExp(String.raw`(?:${label})\s*:?\s*${AMOUNT}`, "i");

/**
 * Parse an OCR-captured amount fragment into a Decimal.
 * Strips currency symbols, thousands commas and a trailing decimal point (regexes like
 * (\d+\.?\d*) can capture "12."), which Decimal would otherwise reject.
 */
function parseOcrAmount(raw: string): Decimal {
  return parseMoneyString(raw.replace(/[$,]/g, "").replace(/\.$/, ""));
}

/**
 * Format an extracted amount as a canonical 2-decimal money string
 * ("9.8" -> "9.80", "76" -> "76.00"), matching how persisted amounts are
 * stored. Avoids float formatting; pads the Decimal's own string form.
 */
function toAmountString(value: Decimal): string {
  const rounded = value.toDecimalPlaces(2);
  const [whole, frac = ""] = rounded.toString().split(".");
  return `${whole}.${frac.padEnd(2, "0")}`;
}

/**
 * Parse structured data from raw OCR text
 */
export function parseReceiptText(rawText: string): OcrExtractedData {
  const lines = rawText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  return {
    merchantName: extractMerchantName(lines),
    amount: extractTotal(lines),
    date: extractDate(lines),
    subtotal: extractSubtotal(lines),
    tax: extractTax(lines),
    tip: extractTip(lines),
    lineItems: extractLineItems(lines),
    rawText,
  };
}

function extractMerchantName(lines: string[]): string | undefined {
  for (const line of lines.slice(0, 5)) {
    // Skip date/time lines
    if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}/.test(line)) continue;
    if (/^\d{1,2}:\d{2}/.test(line)) continue;

    if (line.length > 3 && line.length < 50) {
      const upperRatio = (line.match(/[A-Z]/g) || []).length / line.length;
      if (upperRatio > 0.3 || /^[A-Z]/.test(line)) {
        return line.replace(/[#*]/g, "").trim();
      }
    }
  }
  return lines[0]?.slice(0, 50);
}

function extractTotal(lines: string[]): string | undefined {
  const totalPatterns = [
    amountAfter("total"),
    amountAfter(String.raw`amount\s*(?:due|paid)?`),
    amountAfter("balance"),
  ];

  // Search from bottom up (total usually at end)
  for (let i = lines.length - 1; i >= 0; i--) {
    for (const pattern of totalPatterns) {
      const match = lines[i].match(pattern);
      if (match) {
        return toAmountString(parseOcrAmount(match[1]));
      }
    }
  }

  // Fallback: find largest dollar amount
  const amounts = lines
    .join(" ")
    .match(/(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}/g)
    ?.map((a) => parseOcrAmount(a))
    .filter((a) => a.greaterThan(0) && a.lessThan(10000));

  if (amounts?.length) {
    const largest = amounts.reduce((max, a) => (a.greaterThan(max) ? a : max));
    return toAmountString(largest);
  }

  return undefined;
}

/** YYYY-MM-DD when that day exists; the server refuses a whole scan that carries an impossible date. */
function calendarDate(year: string, month: string, day: string): string | undefined {
  const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : undefined;
}

/** Month first, as before; day first when that is the only order that names a real day (25/12/2026). */
const numericDate = (year: string, first: string, second: string) =>
  calendarDate(year, first, second) ?? calendarDate(year, second, first);

function extractDate(lines: string[]): string | undefined {
  const datePatterns = [
    // MM/DD/YYYY or MM-DD-YYYY
    /(?:^|\D)(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/,
    // MM/DD/YY
    /(?:^|\D)(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2})\b/,
    // Month DD, YYYY
    /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i,
  ];

  const monthMap: Record<string, string> = {
    jan: "01",
    feb: "02",
    mar: "03",
    apr: "04",
    may: "05",
    jun: "06",
    jul: "07",
    aug: "08",
    sep: "09",
    oct: "10",
    nov: "11",
    dec: "12",
  };

  for (const line of lines) {
    // YYYY-MM-DD
    let match = line.match(/(?:^|\D)(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?!\d)/);
    let date = match ? calendarDate(match[1], match[2], match[3]) : undefined;
    if (date) return date;

    // Pattern 1: MM/DD/YYYY
    match = line.match(datePatterns[0]);
    date = match ? numericDate(match[3], match[1], match[2]) : undefined;
    if (date) return date;

    // Pattern 2: MM/DD/YY
    match = line.match(datePatterns[1]);
    if (match) {
      const [, first, second, year] = match;
      date = numericDate(parseInt(year) > 50 ? `19${year}` : `20${year}`, first, second);
      if (date) return date;
    }

    // Pattern 3: Month DD, YYYY
    match = line.match(datePatterns[2]);
    if (match) {
      const [, monthName, day, year] = match;
      const month = monthMap[monthName.toLowerCase().slice(0, 3)];
      date = calendarDate(year, month, day);
      if (date) return date;
    }
  }

  return undefined;
}

function extractSubtotal(lines: string[]): string | undefined {
  const pattern = amountAfter(String.raw`sub\s*total`);
  for (const line of lines) {
    const match = line.match(pattern);
    if (match) {
      return toAmountString(parseOcrAmount(match[1]));
    }
  }
  return undefined;
}

function extractTax(lines: string[]): string | undefined {
  const patterns = [
    amountAfter("tax"),
    amountAfter("hst|gst|pst|vat"),
  ];

  for (const line of lines) {
    for (const pattern of patterns) {
      const match = line.match(pattern);
      if (match) {
        return toAmountString(parseOcrAmount(match[1]));
      }
    }
  }
  return undefined;
}

function extractTip(lines: string[]): string | undefined {
  const patterns = [amountAfter("tip|gratuity")];

  for (const line of lines) {
    for (const pattern of patterns) {
      const match = line.match(pattern);
      if (match) {
        const amount = parseOcrAmount(match[1]);
        if (amount.greaterThan(0)) {
          return toAmountString(amount);
        }
      }
    }
  }
  return undefined;
}

function extractLineItems(lines: string[]): OcrLineItem[] {
  const items: OcrLineItem[] = [];
  const itemPattern = /^(.+?)\s+\$?(\d+\.\d{2})\s*$/;
  const qtyPattern = /^(\d+)\s*[x×@]\s*(.+?)\s+\$?(\d+\.\d{2})\s*$/i;

  for (const line of lines) {
    // Skip total/subtotal/tax lines
    if (
      /total|subtotal|tax|tip|balance|change|cash|card|visa|master/i.test(line)
    ) {
      continue;
    }

    // Try quantity pattern first
    let match = line.match(qtyPattern);
    if (match) {
      items.push({
        description: match[2].trim(),
        amount: match[3],
        // The server refuses a whole scan that carries a quantity of zero.
        quantity: parseInt(match[1], 10) || undefined,
      });
      continue;
    }

    // Try simple item pattern
    match = line.match(itemPattern);
    if (match) {
      const desc = match[1].trim();
      if (desc.length > 2 && desc.length < 50 && !/^\d+$/.test(desc)) {
        items.push({
          description: desc,
          amount: match[2],
        });
      }
    }
  }

  return items;
}

/**
 * Calculate confidence score based on extracted data quality
 */
export function calculateConfidence(data: OcrExtractedData): number {
  let score = 0;
  let maxScore = 0;

  // Merchant name (20 points)
  maxScore += 20;
  if (data.merchantName && data.merchantName.length > 2) {
    score += 20;
  }

  // Amount (30 points)
  maxScore += 30;
  if (data.amount) {
    const amount = parseMoneyString(data.amount);
    if (amount.greaterThan(0) && amount.lessThan(10000)) {
      score += 30;
    } else if (amount.greaterThan(0)) {
      score += 15;
    }
  }

  // Date (25 points)
  maxScore += 25;
  if (data.date) {
    const date = new Date(data.date);
    const now = new Date();
    const daysDiff = Math.abs(
      (now.getTime() - date.getTime()) / (24 * 60 * 60 * 1000)
    );

    if (daysDiff <= 30) {
      score += 25;
    } else if (daysDiff <= 365) {
      score += 15;
    } else {
      score += 5;
    }
  }

  // Line items (15 points)
  maxScore += 15;
  if (data.lineItems && data.lineItems.length > 0) {
    score += Math.min(15, data.lineItems.length * 3);
  }

  // Tax/subtotal consistency (10 points)
  maxScore += 10;
  if (data.subtotal && data.tax && data.amount) {
    const subtotal = parseMoneyString(data.subtotal);
    const tax = parseMoneyString(data.tax);
    const total = parseMoneyString(data.amount);
    const tip = parseMoneyString(data.tip ?? 0);

    const calculated = subtotal.plus(tax).plus(tip);
    if (calculated.minus(total).abs().lessThan(0.02)) {
      score += 10;
    }
  }

  return Math.round((score / maxScore) * 100);
}
