import { calculateNextDate } from "../../core/calculations/recurring/dates";
import { ValidationError } from "../../core/errors";
import { householdToday } from "../householdCalendarToday";

export class TransactionDateHorizonError extends ValidationError {
  constructor(field: string, latestDate: string) {
    super("Transaction dates can be at most one year ahead", [
      { field, message: "Choose " + latestDate + " or an earlier date." },
    ]);
  }
}

/** The inclusive anniversary, clamped to Feb 28 when the next year has no Feb 29. */
export async function latestTransactionWriteDate(
  reader: Parameters<typeof householdToday>[0],
  householdId: string,
): Promise<string> {
  return calculateNextDate(await householdToday(reader, householdId), "yearly");
}

/** The caller has already parsed the input as a canonical calendar day. */
export function assertTransactionWriteDate(date: string, latestDate: string, field = "date"): void {
  if (date > latestDate) throw new TransactionDateHorizonError(field, latestDate);
}
