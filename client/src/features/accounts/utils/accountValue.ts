import type { Account } from "@/lib/api";
import { toMoneyNumber } from "@/lib/money";

const isPropertyOrVehicle = (type: Account["type"]) =>
  type === "real_estate" || type === "vehicle";

export const getAccountDisplayValue = (account: Account): string => {
  const hasEstimatedValue =
    account.estimatedValue !== null &&
    account.estimatedValue !== undefined &&
    account.estimatedValue !== "";

  if (isPropertyOrVehicle(account.type) && hasEstimatedValue) {
    return account.estimatedValue as string;
  }

  return account.balance;
};

export const getAccountDisplayNumber = (account: Account): number =>
  toMoneyNumber(getAccountDisplayValue(account));

const HALF_CENT = 0.005;

/**
 * NEW-05: a liability's balance is the debt owed, so a negative one is a credit
 * in the holder's favour. Group totals are float sums, hence the half cent.
 */
export const isLiabilityCredit = (balance: number): boolean => balance <= -HALF_CENT;
