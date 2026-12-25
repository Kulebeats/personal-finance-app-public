import Decimal from "decimal.js";
import type { Account, MoneyDto } from "@/lib/api";
import { parseMoneyInputDecimal, toMoneyDto } from "@/lib/money";

type RateAccount = Pick<Account, "id" | "name" | "currency">;

export interface TransferCurrencies {
  from: RateAccount;
  to: RateAccount;
}

/** The server's rate format: digits with at most eight decimal places. */
const RATE_PATTERN = /^\d{1,10}(\.\d{1,8})?$/;

/** The two accounts when they hold different currencies, so the transfer needs a rate; otherwise null. */
export function transferCurrencies(
  accounts: readonly RateAccount[] | undefined, fromAccountId?: string, toAccountId?: string,
): TransferCurrencies | null {
  const from = accounts?.find((account) => account.id === fromAccountId);
  const to = accounts?.find((account) => account.id === toAccountId);
  return from && to && from.currency !== to.currency ? { from, to } : null;
}

export function isTransferRate(rate: string | undefined): rate is string {
  return !!rate && RATE_PATTERN.test(rate) && new Decimal(rate).greaterThan(0);
}

export const transferRateMessage = ({ from, to }: TransferCurrencies): string =>
  `Enter how much 1 ${from.currency} is worth in ${to.currency}, with up to 8 decimal places.`;

/** What reaches the destination account, rounded to the cent as the server does; null until both figures are usable. */
export function transferReceived(amount: string, rate: string | undefined, currency: string): MoneyDto | null {
  const sent = parseMoneyInputDecimal(amount);
  if (!sent?.greaterThan(0) || !isTransferRate(rate)) return null;
  return toMoneyDto(sent.times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString(), currency);
}

/** A stored rate without the zeros its column pads it with ("25.50000000" is 25.5). */
export const storedTransferRate = (rate: string | null | undefined): string =>
  rate?.includes(".") ? rate.replace(/\.?0+$/, "") : rate ?? "";
