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
  String.raw`^(?:${NON_TOTAL_LABEL}|amount|balance|tip|gratuity|cash|card|visa|mastercard|currency|payment)(?=$|[^A-Z])`,
  "i",
);
const TENDER_METHOD = String.raw`(?:cash|card|cheque|check|contactless|mobile${LABEL_SEPARATOR}money|bank${LABEL_SEPARATOR}transfer)`;
const PAYMENT_METADATA = String.raw`(?:(?:payment|tender(?:ed)?)${LABEL_SEPARATOR}(?:method|type|(?:by${LABEL_SEPARATOR})?${TENDER_METHOD})|card${LABEL_SEPARATOR}(?:type|number|no|ending)|masked${LABEL_SEPARATOR}card|currency${LABEL_SEPARATOR}(?:code|symbol)|transaction${LABEL_SEPARATOR}type)`;
const CARD_KIND = String.raw`(?:credit|debit|bank|gift|prepaid)`;
const CARD_NETWORK = String.raw`(?:visa|mastercard|amex|maestro|american${LABEL_SEPARATOR}express)`;
const RECEIPT_HEADING = new RegExp(
  String.raw`^(?:sub${LABEL_SEPARATOR}total|(?:tax|vat)${LABEL_SEPARATOR}invoice|(?:cash|card)${LABEL_SEPARATOR}(?:receipt|sales?|payment)|${PAYMENT_METADATA}|${CARD_KIND}${LABEL_SEPARATOR}(?:card|${CARD_NETWORK})|${CARD_NETWORK}${LABEL_SEPARATOR}(?:${CARD_KIND}|card|contactless|electron))(?=$|[^A-Z])`,
  "i",
);
const STOREFRONT_WORD = String.raw`(?:total|cash|card|tip|change|savings?|balance|visa)`;
const STOREFRONT_PREFIX = new RegExp(String.raw`^${STOREFRONT_WORD}$`, "i");
const PAPERWORK_HEADING = new RegExp(
  String.raw`^${STOREFRONT_WORD}${LABEL_SEPARATOR}(?:memo|slip|bill|invoice|voucher|summary|details?|checklist|copy|holder|transaction|purchase|tendered)(?=$|[^A-Z])`,
  "i",
);
const POSSIBLE_STOREFRONT = new RegExp(String.raw`^(${STOREFRONT_WORD})[^A-Z]+(?=[A-Z]{2})`, "i");
const STOREFRONT_SUFFIX =
  /(?:^|\s)(?:shops?|stores?|marts?|markets?|supermarkets?|factory|cent(?:re|er)|gym|ltd|limited|inc|llc|company|traders?|retailers?|retail|outlet|boutique)\.?$/i;
const STOREFRONT_COMPOUND = /^(?:cash\s+(?:&|and)\s+carry|cash\s+crusaders|tip\s+top|change\s+alley|total\s*energies(?:\s.*)?)$/i;
const MASKED_CARD = /^(?:(?:card|visa|mastercard)\s*[:=]?\s*)?(?:[x*•·][\s-]*){4,}\d{0,4}$/i;
const MONEY_IN_CONTINUATION = new RegExp(String.raw`[\d\p{Sc}]|\b${SETTLEMENT_STATUS}\b`, "iu");
// A printed amount, unlike the bare digits of a branch or street number.
const PRINTED_AMOUNT = new RegExp(String.raw`\p{Sc}|\d[.,]\d{2}(?!\d)|\b${SETTLEMENT_STATUS}\b`, "iu");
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

function hasMoneyContext(text: string): boolean {
  return MONEY_IN_CONTINUATION.test(text) || currencySymbols.has(text.slice(0, 3).toUpperCase());
}

function hasStorefrontEvidence(line: string, heading: string, detail: string): boolean {
  return STOREFRONT_PREFIX.test(heading.trim()) && !/^[:=]/.test(detail) && !hasMoneyContext(detail) &&
    (STOREFRONT_SUFFIX.test(line) || STOREFRONT_COMPOUND.test(line));
}

function isNonTotalSummary(line: string): boolean {
  if (RECEIPT_HEADING.test(line) || MASKED_CARD.test(line)) return true;

  const heading = SUMMARY_LABEL.exec(line);
  if (!heading) return false;

  // Require positive storefront evidence before reusing a financial heading as a merchant name.
  return !hasStorefrontEvidence(line, heading[0], line.slice(heading[0].length).trim());
}

function classifySummaryLine(rawLine: string): SummaryLine | undefined {
  const original = rawLine.trim();
  const line = original.replace(LEADING_DECORATION, "");
  const label = RECOGNIZABLE_TOTAL_LABEL.exec(line);
  if (!label) return isNonTotalSummary(line) ? { role: "summary" } : undefined;

  const valueText = line.slice(label[0].length);
  if (OTHER_TOTAL.test(valueText)) return { role: "summary" };

  // A text-only standalone heading is not a competing monetary total.
  if (STANDALONE_LABEL.test(label[1]) && valueText && !hasMoneyContext(valueText)) {
    return hasStorefrontEvidence(line, label[0], valueText) ? undefined : { role: "summary" };
  }

  // Joined or decorated labels can conflict with an exact total. Only the
  // original, exact label can supply a total.
  return { role: "total", valueText, exactLabel: TOTAL_LABEL.exec(original)?.[0] === label[0] };
}

/**
 * A line that could be a shop named with a payment word ("Cash Kings") or a
 * heading we do not know. No later line may be taken for the shop then: it is
 * usually the address, and an automatic expense would carry the street's name.
 */
export function isUnclearStorefront(rawLine: string): boolean {
  const line = rawLine.trim().replace(LEADING_DECORATION, "");
  const heading = POSSIBLE_STOREFRONT.exec(line);
  if (!heading || RECEIPT_HEADING.test(line) || PAPERWORK_HEADING.test(line) || MASKED_CARD.test(line)) return false;

  const detail = line.slice(heading[1].length).trim();
  const code = /^[A-Z]{3}(?![A-Z])/i.exec(detail)?.[0].toUpperCase();
  return !/^[:=]/.test(detail) && !OTHER_TOTAL.test(detail) && !PRINTED_AMOUNT.test(detail) &&
    !(code && currencySymbols.has(code)) && isReceiptSummaryLine(line);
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
