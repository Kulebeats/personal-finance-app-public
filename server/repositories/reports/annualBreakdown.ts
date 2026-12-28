import type { ReportsSpendingBreakdownResponse } from "@shared/reports";
import type { Money } from "../../core/money";
import { moneyFromDto, toMoneyDtoSafe } from "./moneyUtils";

const OTHER = { id: "other", label: "Other", entityId: "other" } as const;

/**
 * Breakdown rows that add up to the year's total. What no category row holds joins Other: investment
 * income without a cash posting, and the cents by which twelve rounded months differ from one rounded year.
 */
export function footAnnualBreakdown(items: ReportsSpendingBreakdownResponse["items"], total: Money, currency: string) {
  const rows = items.map(({ id, label, value, color, entityId }) => ({ id, label, value, color, entityId }));
  const rest = rows.reduce((left, row) => left.subtract(moneyFromDto(row.value, currency)), total);
  if (rest.isZero()) return rows;
  if (!rows.some((row) => row.id === OTHER.id)) {
    return [...rows, { ...OTHER, value: toMoneyDtoSafe(rest, currency), color: undefined }];
  }
  return rows.map((row) => row.id === OTHER.id
    ? { ...row, value: toMoneyDtoSafe(moneyFromDto(row.value, currency).add(rest), currency) } : row);
}
