const TOTAL_LABEL = /^(?:(?:grand\s+)?total|amount\s+(?:due|paid))\b\s*:?\s*/i;
const LABEL_SEPARATOR = String.raw`[\s*_-]*`;
const SETTLEMENT_KIND = String.raw`(?:amount|payment|balance|sum|charge|bill|invoice|order|receipt)`;
const SETTLEMENT_STATUS = String.raw`(?:due|paid|payable|owed|owing|outstanding|settled|to${LABEL_SEPARATOR}(?:pay|be${LABEL_SEPARATOR}paid))`;
const SETTLEMENT_MODIFIER = String.raw`(?:(?:net|gross|grand|final|minimum|remaining|current|previous|past)${LABEL_SEPARATOR})?`;
const SETTLEMENT_LABEL = String.raw`${SETTLEMENT_MODIFIER}(?:${SETTLEMENT_KIND}${LABEL_SEPARATOR}${SETTLEMENT_STATUS}|${SETTLEMENT_STATUS}(?:${LABEL_SEPARATOR}${SETTLEMENT_KIND})?)`;
const RECOGNIZABLE_TOTAL_LABEL = new RegExp(
  String.raw`^((?:(?:grand|invoice|order|receipt|net|gross|final|transaction)${LABEL_SEPARATOR})?total|${SETTLEMENT_LABEL})\s*:?\s*`,
  "i",
);
const STANDALONE_LABEL = new RegExp(String.raw`^(?:total|${SETTLEMENT_STATUS})$`, "i");
const LEADING_DECORATION = /^[\s*#=~|>•_–—()\[\]{}-]+/;
const NON_TOTAL_LABEL = String.raw`(?:(?:(?:sales|local|state|service|federal|city|county|value\s+added)\s+)?(?:tax(?:es)?|vat|gst|hst|pst)|discounts?|savings?|(?:(?:cash|card)\s+)?tender(?:ed)?|change|rounding)`;
const OTHER_TOTAL = new RegExp(String.raw`^(?:items?|${NON_TOTAL_LABEL})(?=$|[^A-Z])`, "i");
const SUMMARY_LABEL = new RegExp(
  String.raw`^(?:sub${LABEL_SEPARATOR}total|${NON_TOTAL_LABEL}|amount|balance|tip|gratuity|cash|(?:(?:credit|debit|bank|gift)\s+)?card|visa|mastercard|currency|payment)(?=$|[^A-Z])`,
  "i",
);
const MONEY_IN_CONTINUATION = new RegExp(String.raw`[\d\p{Sc}]|\b${SETTLEMENT_STATUS}\b`, "iu");
const TOTAL_VALUE = /^(?:([A-Z]{3})\s*)?([K$£€RP])?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{0,2})?)(?:\s+([A-Z]{3}))?$/i;

// The denominations offered when creating an account. A symbol alone cannot
// establish the currency of an OCR total.
const currencySymbols = new Map([
  ["ZMW", "K"],
  ["USD", "$"],
  ["ZAR", "R"],
  ["GBP", "£"],
  ["EUR", "€"],
  ["BWP", "P"],
]);

type SummaryLine = { role: "summary" } | { role: "total"; valueText: string; exactLabel: boolean };

function classifySummaryLine(rawLine: string): SummaryLine | undefined {
  const original = rawLine.trim();
  const line = original.replace(LEADING_DECORATION, "");
  const label = RECOGNIZABLE_TOTAL_LABEL.exec(line);
  if (!label) return SUMMARY_LABEL.test(line) ? { role: "summary" } : undefined;

  const valueText = line.slice(label[0].length);
  if (OTHER_TOTAL.test(valueText)) return { role: "summary" };

  // A single heading word can also be the first word in a store name.
  if (STANDALONE_LABEL.test(label[1]) && valueText &&
    !MONEY_IN_CONTINUATION.test(valueText) && !currencySymbols.has(valueText.slice(0, 3).toUpperCase())) {
    return undefined;
  }

  // Joined or decorated labels can conflict with an exact total. Only the
  // original, exact label can supply a total.
  return { role: "total", valueText, exactLabel: TOTAL_LABEL.exec(original)?.[0] === label[0] };
}

export function isReceiptSummaryLine(line: string): boolean {
  return classifySummaryLine(line) !== undefined;
}

/** Undefined means no total label. Null means a labeled total needs correction. */
export function readReceiptTotalProposal(rawText: string): { amount: string; currency?: string } | null | undefined {
  let amount: string | undefined;
  let currency: string | undefined;
  let allExplicit = true;

  for (const rawLine of rawText.split(/\r\n?|\n/)) {
    const candidate = classifySummaryLine(rawLine);
    if (candidate?.role !== "total") continue;
    if (!candidate.exactLabel) return null;

    const value = TOTAL_VALUE.exec(candidate.valueText);
    if (!value) return null;

    const [, prefix, symbol, rawAmount, suffix] = value;
    const prefixCode = prefix?.toUpperCase();
    const suffixCode = suffix?.toUpperCase();
    if (prefixCode && suffixCode && prefixCode !== suffixCode) return null;

    const code = prefixCode ?? suffixCode;
    if (code && (!currencySymbols.has(code) || (symbol && currencySymbols.get(code) !== symbol.toUpperCase()))) {
      return null;
    }

    const [whole, cents = ""] = rawAmount.replace(/,/g, "").split(".");
    const exactAmount = `${whole.replace(/^0+(?=\d)/, "")}.${cents.padEnd(2, "0")}`;
    if ((amount !== undefined && amount !== exactAmount) || (currency && code && currency !== code)) {
      return null;
    }

    amount = exactAmount;
    currency ??= code;
    // A dropped decimal tail can be reviewed manually.
    allExplicit &&= code !== undefined && exactAmount !== "0.00" && !rawAmount.endsWith(".");
  }

  return amount === undefined ? undefined : { amount, currency: allExplicit ? currency : undefined };
}

/** Currency and exact amount read from agreeing explicit total lines. */
export function readExplicitReceiptTotal(rawText: string): { amount: string; currency: string } | undefined {
  const total = readReceiptTotalProposal(rawText);
  return total?.currency ? { amount: total.amount, currency: total.currency } : undefined;
}
