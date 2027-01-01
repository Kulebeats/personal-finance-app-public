import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import type { ReportsNetWorthChangesResponse } from "@shared/reports";

type NetWorthChangeMoney = MoneyDto & { amount: `${number}` };
const amountPattern = /^-?\d+(?:\.\d{1,2})?$/;
const zeroAmount = /^-?0+(?:\.0+)?$/;

function missingCurrency(currency: unknown): boolean {
  return currency === undefined || currency === null || currency === "";
}

export function readNetWorthChange(raw: unknown, reportCurrency: unknown): NetWorthChangeMoney | null {
  if (!raw || typeof raw !== "object" || !("amount" in raw) ||
      typeof raw.amount !== "string" || !amountPattern.test(raw.amount)) return null;
  const currency = "currency" in raw ? raw.currency : undefined;
  if (isCurrencyCode(reportCurrency)) {
    if (currency !== reportCurrency) return null;
    return { amount: raw.amount as `${number}`, currency: reportCurrency };
  }
  if (!missingCurrency(reportCurrency) || (!missingCurrency(currency) && !isCurrencyCode(currency))) return null;
  // Legacy reports without a unit display the exact amount without a currency label.
  return { amount: raw.amount as `${number}`, currency: "" };
}

export function netWorthChangeCoordinate(money: NetWorthChangeMoney | null): number | null {
  if (!money) return null;
  const value = Number(money.amount);
  return Number.isFinite(value) ? value : null;
}

export function isNegativeNetWorthChange(money: NetWorthChangeMoney): boolean {
  return money.amount.startsWith("-") && !zeroAmount.test(money.amount);
}

function monthLabel(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? day : date.toLocaleDateString("en-US", { timeZone: "UTC", month: "short" });
}

export function netWorthChangeLabel({ period, startPeriod, spansGap }: ReportsNetWorthChangesResponse["periods"][number]) {
  return spansGap && startPeriod ? `${monthLabel(startPeriod)}–${monthLabel(period)}` : monthLabel(period);
}

/** Financial reports carry their own unit, which can differ from the viewer's preference. */
export function formatNetWorthChange(money: NetWorthChangeMoney, showPlus = false): string {
  const amount = zeroAmount.test(money.amount) ? "0" : money.amount;
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: /\.\d*[1-9]/.test(amount) ? 2 : 0,
    maximumFractionDigits: 2,
    signDisplay: showPlus ? "always" : "auto",
    ...(isCurrencyCode(money.currency) ? { style: "currency", currency: money.currency } : {}),
  }).format(amount);
}

export function formatNetWorthChangeAxis(amount: number, currency: unknown): string {
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
    ...(isCurrencyCode(currency) ? { style: "currency", currency } : {}),
  }).format(amount);
}
