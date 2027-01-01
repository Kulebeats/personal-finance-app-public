import { isCurrencyCode } from "@shared/denomination";
import type { Transaction } from "@/lib/api";
import { toMoneyNumber } from "@/lib/money";

export function dashboardTransferDirection(transaction: Pick<Transaction, "type"> & { isTransferIn?: boolean | null }) {
  if (transaction.type !== "transfer") return null;
  if (transaction.isTransferIn === true) return "Transfer in";
  if (transaction.isTransferIn === false) return "Transfer out";
  return "Transfer";
}

export function formatDashboardTransactionAmount(
  { type, amount }: Pick<Transaction, "type"> & { amount: { amount: string; currency?: string | null } },
  formatCurrency: (value: number, currency: string) => string,
): string {
  if (isCurrencyCode(amount.currency)) {
    const value = toMoneyNumber(amount.amount);
    const formatted = formatCurrency(type === "expense" ? -value : value, amount.currency);
    return type === "income" ? `+${formatted}` : formatted;
  }

  const raw = amount.amount;
  let displayed = raw;
  if (type === "expense") {
    const magnitude = raw.replace(/^[+-]/, "");
    displayed = raw.startsWith("-") || /^0+(?:\.0+)?$/.test(magnitude) ? magnitude : `-${magnitude}`;
  } else if (type === "income" && !/^[+-]/.test(raw)) {
    displayed = `+${raw}`;
  }
  return `${displayed} (currency unknown)`;
}
