import { and, eq } from "drizzle-orm";
import { households } from "@shared/schema";
import { householdCalendarDate } from "@shared/household-calendar";
import type { db } from "../db";
import { readableMembershipPredicate } from "../core/authz/transaction-visibility";
import { calendarClock, storedHouseholdCalendarZone } from "../services/householdCalendarToday";
import type { HouseholdContext } from "../middleware/householdGuard";
import { can } from "../core/authz/capabilities";
import { ForbiddenError } from "../core/errors";

/** HTTP readers always supply their verified actor. Household-wide reads must
 * name the internal system operation rather than infer it from a missing actor. */
export type BudgetReadContext =
  | { kind: "actor"; actor: HouseholdContext }
  | { kind: "system"; purpose: string; sharedOnly?: boolean };

export function assertBudgetReadContext(householdId: string, context: BudgetReadContext): void {
  if (context?.kind === "actor" && context.actor?.householdId === householdId && context.actor.userId && can(context.actor.role, "financial.read")) return;
  if (context?.kind === "system" && context.purpose?.trim()) return;
  throw new ForbiddenError("A verified budget read context is required");
}

/** The caller supplies the same transaction used for financial data. */
export async function readBudgetRecognitionDate(reader: Pick<typeof db, "select">, householdId: string,
  context: BudgetReadContext, observedAt?: Date): Promise<string | undefined> {
  assertBudgetReadContext(householdId, context);
  const [household] = await reader.select({ timeZone: households.timeZone }).from(households).where(and(
    eq(households.id, householdId), context.kind === "actor" ? readableMembershipPredicate(context.actor) : undefined,
  ));
  if (!household) return undefined;
  return householdCalendarDate(observedAt ?? calendarClock.now(), storedHouseholdCalendarZone(household.timeZone));
}
