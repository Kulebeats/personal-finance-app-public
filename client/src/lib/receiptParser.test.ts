/**
 * Receipt parser money-precision tests.
 *
 * OCR proposals become pending receipt data. Monetary amounts preserve
 * precision and use canonical two-decimal strings.
 */
import { describe, expect, it } from "vitest";
import { readExplicitReceiptTotal } from "@shared/receipt-total";
import { calculateConfidence, parseReceiptText } from "./receiptParser";

const RECEIPT = [
  "SHOPRITE LUSAKA",
  "07/01/2026 14:32",
  "Bread 12.50",
  "Milk 18.75",
  "2 x Eggs 30.00",
  "Subtotal: 61.25",
  "VAT: 9.80",
  "Tip: 5.00",
  "Total: 76.05",
].join("\n");

describe("parseReceiptText", () => {
  it("extracts total, subtotal, tax, and tip as canonical 2-dp strings", () => {
    const parsed = parseReceiptText(RECEIPT);

    expect(parsed.amount).toBe("76.05");
    expect(parsed.subtotal).toBe("61.25");
    expect(parsed.tax).toBe("9.80");
    expect(parsed.tip).toBe("5.00");
  });

  it("keeps a manual amount proposal when OCR drops the cents", () => {
    const parsed = parseReceiptText("STORE\nTotal: 76.");
    expect(parsed.amount).toBe("76.00");
  });

  it("falls back to the largest scanned amount when no total line exists", () => {
    const parsed = parseReceiptText(
      ["CORNER SHOP", "Item A 12.99", "Item B 45.10", "Item C 7.25"].join("\n"),
    );
    expect(parsed.amount).toBe("45.10");
  });

  it.each([
    "CASH & CARRY",
    "CASH CRUSADERS",
    "Card Factory",
    "Tip Top",
    "Change Alley",
    "Savings Mart",
    "Balance Gym",
    "Visa Centre",
    "CASH CORNER MARKET",
    "Balance Retail Ltd.",
    "TOTAL ENERGIES",
    "TotalEnergies Kabulonga",
  ])("recognizes the storefront name %s before the address", (store) => {
    const text = `${store}\nCairo Road\n2026-12-20\nBread 45.50\nTOTAL ZMW 45.50`;
    expect(parseReceiptText(text)).toMatchObject({ merchantName: store, amount: "45.50" });
    expect(readExplicitReceiptTotal(text)).toEqual({ amount: "45.50", currency: "ZMW" });
  });

  it.each(["CASH KINGS", "CASH KINGS BRANCH 2", "CASH & CARRY 2", "TIP TOP TYRES", "Balance Beauty Salon", "Total Lusaka"])(
    "leaves the shop blank rather than naming the street when %s is unclear", (store) => {
      const text = `${store}\nCairo Road\n2026-12-20\nBread 45.50\nTOTAL ZMW 45.50`;
      expect(parseReceiptText(text).merchantName).toBeUndefined();
      expect(parseReceiptText(text).amount).toBe("45.50");
      // A shop printed above it is still the shop.
      expect(parseReceiptText(`SHOPRITE\n${text}`).merchantName).toBe("SHOPRITE");
    });

  it.each(["CASH GIVEN ZMW 50.00", "CASH ZMW 50", "CARD USED 45.50", "CHANGE K4.50"])(
    "still reads the shop below the payment line %s", (payment) => {
      const parsed = parseReceiptText(`${payment}\nSHOPRITE\n2026-12-20\nTOTAL ZMW 45.50`);
      expect(parsed).toMatchObject({ merchantName: "SHOPRITE", amount: "45.50", currency: "ZMW" });
    });

  it("recognizes the shop after a tax invoice title", () => {
    const parsed = parseReceiptText("TAX INVOICE\nSHOPRITE\n2026-12-20\nTOTAL ZMW 45.50");
    expect(parsed.merchantName).toBe("SHOPRITE");
  });

  it("excludes empty and decorated financial headings from merchant evidence", () => {
    const text = "CREDIT CARD\nSALES TAX\nCASH:\n*** BALANCE ***\nTIP -\n2026-12-20\nTOTAL ZMW 45.50";
    expect(parseReceiptText(text)).toMatchObject({ amount: "45.50", lineItems: [] });
    expect(parseReceiptText(text).merchantName).toBeUndefined();
    expect(readExplicitReceiptTotal(text)).toEqual({ amount: "45.50", currency: "ZMW" });
  });

  it("extracts the merchant and line items", () => {
    const parsed = parseReceiptText(RECEIPT);
    expect(parsed.merchantName).toBe("SHOPRITE LUSAKA");
    expect(parsed.lineItems?.length).toBeGreaterThanOrEqual(2);
    expect(parsed.lineItems?.[0]).toMatchObject({
      description: "Bread",
      amount: "12.50",
    });
  });
});

describe("parseReceiptText on Zambian receipts", () => {
  it.each([
    ["TOTAL K45.50", "45.50"],
    ["TOTAL: ZMW 1,234.50", "1234.50"],
    ["Amount due K 980.00", "980.00"],
  ])("reads the total from %s", (line, amount) => {
    expect(parseReceiptText(`RAVEN MARKET\n${line}`).amount).toBe(amount);
  });

  it.each([
    ["2026-11-25 09:10", "2026-11-25"],
    ["25/11/2026 09:10", "2026-11-25"],
    ["11/25/2026", "2026-11-25"],
    ["25-11-26", "2026-11-25"],
    // No order of these numbers is a real day, and the server refuses such a date.
    ["31/02/2026", undefined],
    ["45/67/2026", undefined],
  ])("reads the date from %s", (line, date) => {
    expect(parseReceiptText(`RAVEN MARKET\n${line}\nTOTAL 45.50`).date).toBe(date);
  });

  it("drops a quantity of zero instead of sending one the server refuses", () => {
    const [item] = parseReceiptText("RAVEN MARKET\n0 x Bread 12.50").lineItems ?? [];
    expect(item).toMatchObject({ description: "Bread", amount: "12.50" });
    expect(item.quantity).toBeUndefined();
  });
});

describe("readExplicitReceiptTotal", () => {
  it.each([
    { text: "TOTAL: ZMW 1,234.50", amount: "1234.50", currency: "ZMW" },
    { text: "Grand Total 45.5 eur", amount: "45.50", currency: "EUR" },
    { text: "Amount due: ZAR 980", amount: "980.00", currency: "ZAR" },
    { text: "Amount paid GBP 9.25", amount: "9.25", currency: "GBP" },
    { text: "TOTAL USD $45.50", amount: "45.50", currency: "USD" },
    { text: "TOTAL K45.50 ZMW", amount: "45.50", currency: "ZMW" },
    { text: "TOTAL P45.50 BWP", amount: "45.50", currency: "BWP" },
    {
      text: "TOTAL GBP 45.50\nAmount paid 45.5 GBP",
      amount: "45.50",
      currency: "GBP",
    },
    {
      text: [
        "TOTAL ENERGY SHOP", "*** SUBTOTAL USD 44.50 ***", "TOTAL TAX 1.00",
        "TOTAL USD 45.50", "BALANCE USD 0.00", "TOTAL CASH TENDERED USD 50.00",
      ].join("\n"),
      amount: "45.50",
      currency: "USD",
    },
  ])("reads $text from an explicit total", ({ text, amount, currency }) => {
    expect(readExplicitReceiptTotal(text)).toEqual({ amount, currency });
    expect(parseReceiptText(text)).toMatchObject({ amount, currency });
  });

  it.each([
    "GRANDTOTAL USD 80.00",
    "AMOUNTDUE USD 80.00",
    "AMOUNTPAID USD 80.00",
    "TOTALUSD 80.00",
    "TOTALK80.00",
    "GRAND-TOTAL USD 80.00",
    "*** TOTAL USD 80.00 ***",
    "TOTAL USD 80.00 ***",
    "AMOUNT PAYABLE USD 80.00",
    "TOTAL PAYABLE USD 80.00",
    "PAYMENT DUE USD 80.00",
    "BALANCE DUE USD 80.00",
    "BALANCE OUTSTANDING USD 80.00",
    "DUE AMOUNT USD 80.00",
    "Amount to pay USD 80.00",
    "Net payable USD 80.00",
    "Minimum payment due USD 80.00",
  ])("withholds automatic and fallback amounts around a recognizable competing total: %s", (competing) => {
    const valid = "TOTAL USD 45.50";
    for (const candidate of [competing, `${valid}\n${competing}`, `${competing}\n${valid}`]) {
      const text = `STORE\nBread 12.50\n${candidate}`;
      expect(readExplicitReceiptTotal(text)).toBeUndefined();
      expect(parseReceiptText(text).amount).toBeUndefined();
    }
  });

  it.each([
    "TOTAL 45.50",
    "TOTAL $45.50",
    "TOTAL K45.50",
    "CURRENCY ZMW\nTOTAL K45.50",
    "TOTAL ZMW 45.",
    "TOTAL ZMW 45,50",
    "TOTAL ZMW 12,34.50",
    "TOTAL USD 45.500",
    "TOTAL USD 45.50abc",
    "TOTAL USD 45.50 80.00",
    "TOTAL XYZ 45.50",
    "TOTAL USD 0.00",
    "TOTAL USD 000.0",
    "TOTAL USD 45.50\nTOTAL PAID EUR 80.00",
    "TOTAL PAID EUR 80.00\nTOTAL USD 45.50",
    "TOTAL USD 45.50\nTOTAL DUE 80.00",
    "TOTAL DUE 80.00\nTOTAL USD 45.50",
    "TOTAL USD 45.50\nTOTAL PAYABLE USD 80.00",
    "TOTAL EUR 45.50 USD",
    "TOTAL USD K45.50",
    "TOTAL USD 45.50\nTOTAL USD 44.50",
    "TOTAL USD 45.50\nTOTAL ZMW 45.50",
    "TOTAL USD 45.50\nAmount paid 45.50",
    "TOTAL USD 45.50\nAmount paid 44.50",
    "TOTAL USD 45.50\nAmount paid USD 45,50",
    "TOTAL USD 45.50\nTOTAL USD lO.50",
    "TOTAL USD 45.50\nGrand total:\nUSD 44.50",
    "SUBTOTAL ZMW 45.50",
    "Balance USD 45.50",
    "Total tax USD 45.50",
    "Amount USD 45.50",
    "Item A 45.50",
  ])("requires an unambiguous amount and ISO currency on a total line in %s", (text) => {
    expect(readExplicitReceiptTotal(text)).toBeUndefined();
  });
});

describe("manual receipt amount proposals", () => {
  it.each(["TOTAL 45.50", "TOTAL K45.50", "TOTAL $45.50", "TOTAL ZMW 45."])(
    "keeps the amount in %s without supplying a currency",
    (line) => {
      const parsed = parseReceiptText(line);
      expect(parsed.amount).toBe(line.endsWith(".") ? "45.00" : "45.50");
      expect(parsed.currency).toBeUndefined();
    },
  );

  it.each([
    "TOTAL USD 45,50",
    "TOTAL USD 45.500",
    "TOTAL USD 45.50abc",
    "TOTAL USD 45.50 80.00",
    "TOTAL USD 45.50\nTOTAL USD 44.50",
    "TOTAL DUE USD 45.50",
    "TOTAL PAID USD 45.50",
    "TOTAL PAYABLE USD 45.50",
  ])("leaves a malformed or conflicting total unset in %s", (text) => {
    expect(parseReceiptText(`STORE\nBread 12.50\n${text}`).amount).toBeUndefined();
  });

  it("does not promote a subtotal or balance to the receipt total", () => {
    const parsed = parseReceiptText("STORE\nSubtotal: 450.00\nBalance: 400.00");
    expect(parsed.amount).toBeUndefined();
    expect(parsed.subtotal).toBe("450.00");
  });
});

describe("calculateConfidence", () => {
  it("counts an amount-paid line once, at its total role", () => {
    const date = new Date().toISOString().slice(0, 10);
    const parsed = parseReceiptText(`TOTAL ENERGY SHOP\n${date}\nAmount paid USD 45.50`);
    expect(parsed).toMatchObject({ amount: "45.50", merchantName: "TOTAL ENERGY SHOP", date, lineItems: [] });
    expect(calculateConfidence(parsed)).toBe(75);
  });

  it("requires merchant and item evidence beyond a date and financial summary", () => {
    const date = new Date().toISOString().slice(0, 10);
    const parsed = parseReceiptText([
      "AMOUNT PAID USD 45.50", `Date: ${date}`, "SUBTOTAL 45.50", "CASH 50.00", "CHANGE 4.50",
    ].join("\n"));
    expect(parsed).toMatchObject({ amount: "45.50", date, lineItems: [] });
    expect(parsed.merchantName).toBeUndefined();
    expect(calculateConfidence(parsed)).toBe(55);
  });

  it.each([
    "PAYMENT METHOD: CASH",
    "PAYMENT BY CASH",
    "PAYMENT BY CREDIT CARD",
    "PAYMENT BY VISA",
    "PAYMENT BY VISA MARKET",
    "PAYMENT MODE: CASH",
    "VAT SUMMARY",
    "TAX INVOICE CORNER SHOP",
    "CASH MEMO",
    "TOTAL CHECKLIST",
    "CASH PAYMENT",
    "CARD TYPE: VISA",
    "VISA DEBIT",
    "DEBIT MASTERCARD",
    "CASH RECEIPT",
    "CASH SALE",
    "TENDER TYPE: CARD",
    "CURRENCY CODE: USD",
    "CARD NUMBER: XXXX XXXX XXXX XXXX",
    "VISA XXXX XXXX XXXX XXXX",
    "XXXX XXXX XXXX XXXX",
    "SUBTOTAL BEFORE TAX",
  ])("keeps %s out of merchant confidence", (metadata) => {
    const date = new Date().toISOString().slice(0, 10);
    const tail = `${date}\nTOTAL ZMW 45.50`;
    const unidentified = parseReceiptText(`${metadata}\n${tail}`);
    const identified = parseReceiptText(`${metadata}\nCASH & CARRY\n${tail}`);

    expect(unidentified.merchantName).toBeUndefined();
    expect(calculateConfidence(unidentified)).toBe(55);
    expect(identified.merchantName).toBe("CASH & CARRY");
    expect(calculateConfidence(identified)).toBe(75);
  });

  it("keeps multiword tender and tax labels out of the 75-point receipt", () => {
    const date = new Date().toISOString().slice(0, 10);
    const parsed = parseReceiptText(
      `CREDIT CARD USD 45.50\nSALES TAX 3.00\nSTORE\n${date}\nTOTAL USD 45.50`,
    );
    expect(parsed).toMatchObject({ merchantName: "STORE", date, amount: "45.50", lineItems: [] });
    expect(calculateConfidence(parsed)).toBe(75);
  });

  it.each([
    "BREAD K45.50", "BREAD K 45.50", "BREAD 45.50 K", "BREAD ZMW 45.50",
    "BREAD ZMW45.50", "BREAD 45.50 ZMW", "BREAD 45.50USD", "BREAD 45.50 (USD)",
    "BREAD$45.50", "BREAD 45.50 €", "BREAD cad 45.50",
  ])("keeps a currency-marked item out of merchant and manual total evidence: %s", (item) => {
    const date = new Date().toISOString().slice(0, 10);
    const parsed = parseReceiptText(`${date}\n${item}\nTOTAL ZMW 45.50`);
    expect(parsed.merchantName).toBeUndefined();
    expect(calculateConfidence(parsed)).toBeLessThan(75);
    expect(parseReceiptText(`${date}\n${item}`).amount).toBeUndefined();
  });

  it("keeps dates and settlement lines out of item fallback", () => {
    const parsed = parseReceiptText("Date: 2026-11-25 80.00\nBALANCE 50.00\n*** SUBTOTAL 45.50 ***");
    expect(parsed).toMatchObject({ date: "2026-11-25", lineItems: [] });
    expect(parsed.merchantName).toBeUndefined();
    expect(parsed.amount).toBeUndefined();
  });
  it("awards the consistency bonus when subtotal + tax + tip equals total", () => {
    const consistent = calculateConfidence({
      merchantName: "SHOPRITE LUSAKA",
      amount: "76.05",
      subtotal: "61.25",
      tax: "9.80",
      tip: "5.00",
      date: new Date().toISOString().slice(0, 10),
      lineItems: [{ description: "Bread", amount: "12.50" }],
    });
    const inconsistent = calculateConfidence({
      merchantName: "SHOPRITE LUSAKA",
      amount: "99.99",
      subtotal: "61.25",
      tax: "9.80",
      tip: "5.00",
      date: new Date().toISOString().slice(0, 10),
      lineItems: [{ description: "Bread", amount: "12.50" }],
    });

    expect(consistent).toBeGreaterThan(inconsistent);
  });

  it("does not lose the bonus to float drift (0.1 + 0.2 class sums)", () => {
    // 10.10 + 0.30 + 0.00 = 10.40 exactly in Decimal; float math gives
    // 10.400000000000002 and a naive Math.abs comparison can leak past 0.02
    // in adversarial cases. The Decimal path must award the bonus.
    const score = calculateConfidence({
      merchantName: "FLOAT MART",
      amount: "10.40",
      subtotal: "10.10",
      tax: "0.30",
      date: new Date().toISOString().slice(0, 10),
    });
    const withoutBonus = calculateConfidence({
      merchantName: "FLOAT MART",
      amount: "10.99",
      subtotal: "10.10",
      tax: "0.30",
      date: new Date().toISOString().slice(0, 10),
    });
    expect(score).toBeGreaterThan(withoutBonus);
  });
});
