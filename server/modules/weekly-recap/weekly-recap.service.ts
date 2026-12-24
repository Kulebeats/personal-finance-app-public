/**
 * Weekly Recap Module - Service
 *
 * Fetches and aggregates weekly recap data from analytics and recurring services.
 *
 * @module modules/weekly-recap/service
 */

import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db";
import { analyticsService } from "../../services/AnalyticsService";
import { recurringService } from "../../services/RecurringService";
import type { VisibleRecurringRule } from "../../services/recurring/RecurringDenomination";
import { householdRepository } from "../../repositories/HouseholdRepository";
import type { SpendingBreakdownSnapshot } from "../../repositories/reports/types";
import { SpendingDenominationUnavailable } from "../../repositories/reports/spendingBreakdownInputs";
import { can } from "../../core/authz/capabilities";
import { ConflictError, ForbiddenError, HttpError } from "../../core/errors";
import { CalculationError } from "../../core/calculations/errors";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { logger } from "../../utils/logger";
import { Money, toMoneyDto } from "../../core/money";
import type { MoneyDto } from "@shared/money";
import { householdMembers, households, users, type RecurringTransaction } from "@shared/schema";
import type { ReportsSpendingBreakdownResponse } from "@shared/reports";
import { totalRecapBills } from "./recap-bills";
import { projectRecipientWorth, readRecipientWorth } from "./recap-worth.reader";
import {
  assertReportExportVisibility, readReportExportVisibilityRevision, ReportExportVisibilityConflict,
} from "../reports/reportExportVisibility";
import { addDays, daysBetween, readHouseholdToday, RECAP_WEEK_DAYS, type RecapWeek } from "./recap-week";
import {
  readCapturedRecapHistory, unavailableHistorySpending, unavailableHistoryWorth,
} from "./recap-period-capture.reader";
import type { TransactionType } from "../../utils/withTransaction";
import { getPostgresError } from "../../utils/postgresError";
import { getWeeklyRecapSettings } from "../../repositories/UserDisplayPreferences";
import type {
  WeeklyRecapData,
  WeeklyRecapHistoryData,
  RecapHistorySpending,
  SpendingData,
  RecurringData,
  UpcomingBillsData,
  CategorySpending,
  UpcomingRecurring,
} from "@shared/weekly-recap";

// Type for spending breakdown item
type SpendingBreakdownItem = ReportsSpendingBreakdownResponse["items"][number];

class RecapReportingCurrencyUnavailable extends HttpError {
  readonly statusCode = 422;
  readonly code = "FINANCIAL_DATA_UNAVAILABLE";

  constructor() {
    super("Weekly recap spending requires a valid household reporting currency.");
  }
}

function requireRecapReportingCurrency(value: string | null | undefined): string {
  const currency = value?.trim();
  if (!currency || !/^[A-Za-z]{3}$/.test(currency)) throw new RecapReportingCurrencyUnavailable();
  return currency.toUpperCase();
}

/**
 * Convert MoneyDto/string/number to Money for safe arithmetic. An absent value
 * is zero; a value that is not a decimal throws (OPS-006: never a silent zero).
 */
const toMoney = (
  value: MoneyDto | number | string | null | undefined,
  currency: string = "ZMW"
): Money => {
  if (value === null || value === undefined) return Money.zero(currency);
  // A10: a DTO with an empty amount is malformed, not zero.
  if (typeof value === "object" && value.amount === "") throw new CalculationError("INVALID_MONEY", { value: "" });
  const money = typeof value === "object"
    ? new Money(value.amount, value.currency || currency)
    : new Money(String(value), currency);
  // Decimal parses "NaN" and "Infinity"; neither is an amount.
  if (!money.amount.isFinite()) throw new CalculationError("INVALID_MONEY", { value: money.amount.toString() });
  return money;
};

/**
 * Week-on-week change in percent, exact on Money, rounded half-up to 2 places at
 * the contract edge; null when there is no previous spending to compare with.
 */
function percentChange(current: Money, previous: Money): number | null {
  if (!previous.gt(0)) return null;
  return current.amount.minus(previous.amount).div(previous.amount).times(100).toDecimalPlaces(2).toNumber();
}

/** The bills' total, or why there is none. No bills needs neither. */
function billsTotal(rules: VisibleRecurringRule[]): Omit<UpcomingBillsData, "upcoming" | "count"> {
  if (!rules.length) return { totalMoney: null };
  const total = totalRecapBills(rules.map(({ amount, amountType, verifiedCurrency }) =>
    ({ amount, amountType, currency: verifiedCurrency })));
  if (total.money === null) return { totalMoney: null, totalUnavailableReason: total.gap };
  return { totalMoney: toMoneyDto(total.money), totalIsEstimate: total.isEstimate };
}

function formatUpcomingBills(rules: VisibleRecurringRule[]): UpcomingBillsData {
  return {
    // CONTRACT-003: Use "dueDate" instead of "date"
    // CONTRACT-004: Convert amount to number instead of string
    upcoming: rules.map(bill => ({
      id: bill.id,
      name: bill.name,
      amount: toMoney(bill.amount).toNumber(), // Convert to number
      // OPS-006: the proven currency travels with the amount; an unproven one is said, not guessed.
      amountMoney: bill.verifiedCurrency ? toMoneyDto(bill.amount, bill.verifiedCurrency) : null,
      amountType: bill.amountType,
      dueDate: bill.nextDueDate, // Renamed from "date" to "dueDate"
      frequency: bill.frequency,
    })),
    count: rules.length,
    ...billsTotal(rules),
  };
}

/** The old `recurring` field when no bill is due; with any bill it is null (see WeeklyRecapData). */
const NO_RECURRING: RecurringData = { upcoming: [], count: 0, totalAmount: 0 };

// Re-export for external use
export type { WeeklyRecapData as WeeklyRecap };

/** Check the same explicit recipient before projection and at publication. */
export async function requireRecapRecipient(householdId: string, userId: string): Promise<HouseholdContext> {
  const membership = await householdRepository.findMember(householdId, userId);
  if (!membership || !can(membership.role, "financial.read")) {
    throw new ForbiddenError("Weekly recap access denied");
  }
  return { householdId, userId, role: membership.role };
}

type RecapHistoryEntry = WeeklyRecapHistoryData["history"][number];

function assignCapturedWeeks(weeks: RecapWeek[], captures: RecapHistoryEntry[]) {
  const assignments = new Map<RecapWeek, RecapHistoryEntry>();
  const remaining = new Map(captures.map(capture => [capture.weekStart, capture]));
  for (const week of weeks) {
    const exact = remaining.get(week.from);
    if (!exact || exact.weekEnd !== week.to) continue;
    assignments.set(week, exact);
    remaining.delete(week.from);
  }

  // Consider the remaining slots together so a range cannot take a weak
  // overlap in a newer slot before its stronger overlap in an older one.
  const overlaps = weeks.filter(week => !assignments.has(week)).flatMap(week =>
    [...remaining.values()].flatMap(capture => {
      const from = week.from > capture.weekStart ? week.from : capture.weekStart;
      const to = week.to < capture.weekEnd ? week.to : capture.weekEnd;
      return from <= to ? [{ week, capture, days: daysBetween(from, to) + 1 }] : [];
    }));
  overlaps.sort((left, right) => right.days - left.days || right.capture.weekEnd.localeCompare(left.capture.weekEnd));

  for (const { week, capture } of overlaps) {
    if (assignments.has(week) || !remaining.has(capture.weekStart)) continue;
    assignments.set(week, capture);
    remaining.delete(capture.weekStart);
  }
  return assignments;
}

class WeeklyRecapService {
  /**
   * Get complete weekly recap data
   */
  async getRecap(
    householdId: string,
    userId: string,
    from: string,
    to: string
  ): Promise<WeeklyRecapData> {
    const recipient = await requireRecapRecipient(householdId, userId);
    // OPS-007: the saved toggles decide which sections this recap holds.
    const settings = await getWeeklyRecapSettings(userId);
    const sections = { goals: settings.includeGoals, recurring: settings.includeRecurring };

    // The comparison week is the seven dates before this one (NEW-31).
    const prevFrom = addDays(from, -7);
    const prevTo = addDays(from, -1);

    const [[spendingData, prevSpendingData], upcomingBills] = await Promise.all([
      this.withSpendingSnapshot(householdId, async (snapshot) => {
        const activeSnapshot = { ...snapshot, activeAccountsOnly: true };
        const spending = await this.getSpendingInternal(householdId, userId, from, to, activeSnapshot);
        const previous = await this.getSpendingInternal(householdId, userId, prevFrom, prevTo, activeSnapshot);
        return [spending, previous] as const;
      }),
      sections.recurring ? this.getUpcomingRecurring(recipient, from, to) : formatUpcomingBills([]),
    ]);

    // Build spending response with aligned field names (CONTRACT-001, CONTRACT-002, CONTRACT-005)
    const spendingResponse: SpendingData = {
      total: spendingData.total.toNumber(),
      totalMoney: toMoneyDto(spendingData.total),
      // CONTRACT-001: Use "topCategories" instead of "categories"
      // CONTRACT-002: Use "name" instead of "categoryName"
      topCategories: spendingData.categories.map((cat) => ({
        categoryId: cat.categoryId,
        name: cat.categoryName, // Renamed from categoryName to name
        amount: cat.amount.toNumber(),
        amountMoney: toMoneyDto(cat.amount),
        percent: cat.percent,
      })),
      // CONTRACT-005: Add hasData field
      hasData: spendingData.categories.length > 0 || spendingData.total.gt(0),
      // OPS-006: computed on Money; the float version rounded 1.005 % down to 1.00 %.
      changePercent: percentChange(spendingData.total, prevSpendingData.total),
      // CONTRACT-005: Add trend data (empty for now, could be populated from daily data)
      trend: [],
    };

    await requireRecapRecipient(householdId, userId);
    // Run after other assembly: both periods share the current account audience.
    const netWorthResponse = await readRecipientWorth(householdId, userId, from, to);
    return {
      weekStart: from,
      weekEnd: to,
      netWorth: netWorthResponse,
      spending: spendingResponse,
      upcomingBills,
      recurring: upcomingBills.count ? null : NO_RECURRING,
      sections,
    };
  }

  async getHistory(householdId: string, userId: string, weeks: RecapWeek[], today: string): Promise<WeeklyRecapHistoryData> {
    const [preview, ...completed] = weeks;
    if (!preview) return { history: [] };
    for (let attempt = 0; ; attempt++) {
      try {
        const { actor, revision, history } = await db.transaction(async tx => {
          const actor = await this.readHistoryRecipient(tx, householdId, userId);
          const revision = await readReportExportVisibilityRevision(tx, householdId);
          const [household] = await tx.select({ currency: households.currency })
            .from(households).where(eq(households.id, householdId)).limit(1);
          const currency = requireRecapReportingCurrency(household?.currency);
          const captured = await readCapturedRecapHistory(tx, actor, weeks.at(-1)!.from, today);
          const assignments = assignCapturedWeeks(completed, captured);
          const spending = await this.readHistorySpending(householdId, userId, preview, { tx, currency, activeAccountsOnly: true });
          const [netWorth] = await projectRecipientWorth(tx, householdId, userId, [preview]);
          const history = [
            { weekStart: preview.from, weekEnd: preview.to, summary: { netWorth, ...spending } },
            ...completed.map(week => assignments.get(week) ?? {
              weekStart: week.from, weekEnd: week.to,
              summary: { netWorth: unavailableHistoryWorth, ...unavailableHistorySpending },
            }),
          ];
          return { actor, revision, history };
        }, { isolationLevel: "repeatable read", accessMode: "read only" });

        // Membership and source visibility must still match the projection at publication.
        await db.transaction(async tx => {
          const current = await this.readHistoryRecipient(tx, householdId, userId, true);
          if (current.role !== actor.role) throw new ReportExportVisibilityConflict();
          await assertReportExportVisibility(tx, householdId, revision);
        }, { isolationLevel: "read committed" });
        return { history };
      } catch (error) {
        if (!(error instanceof ReportExportVisibilityConflict) && getPostgresError(error)?.code !== "40001") throw error;
        if (attempt === 1) throw new ConflictError("Weekly recap sources changed. Retry recap history.");
      }
    }
  }

  private async readHistoryRecipient(tx: TransactionType, householdId: string, userId: string, lock = false): Promise<HouseholdContext> {
    const query = tx.select({ role: householdMembers.role }).from(householdMembers)
      .innerJoin(users, eq(users.id, householdMembers.userId)).where(and(
        eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId), isNull(users.erasedAt),
      ));
    const [grant] = await (lock ? query.for("share") : query);
    if (!grant || !can(grant.role, "financial.read")) throw new ForbiddenError("Weekly recap access denied");
    return { householdId, userId, role: grant.role };
  }

  private async readHistorySpending(
    householdId: string, userId: string, { from, to }: RecapWeek, snapshot: SpendingBreakdownSnapshot,
  ): Promise<RecapHistorySpending> {
    try {
      const { total } = await this.getSpendingInternal(householdId, userId, from, to, snapshot);
      return { spending: total.toNumber(), spendingMoney: toMoneyDto(total) };
    } catch (error) {
      // Database failures still reject the entire history response.
      if (error instanceof SpendingDenominationUnavailable) return unavailableHistorySpending;
      if (!(error instanceof CalculationError) || error.code !== "MISSING_FX_RATE") throw error;
      return { spending: null, spendingMoney: null, spendingUnavailableReason: "MISSING_FX_RATE" };
    }
  }

  private withSpendingSnapshot<T>(
    householdId: string,
    read: (snapshot: SpendingBreakdownSnapshot) => Promise<T>,
  ): Promise<T> {
    return db.transaction(async (tx) => {
      const [household] = await tx.select({ currency: households.currency }).from(households)
        .where(eq(households.id, householdId)).limit(1);
      return read({ tx, currency: requireRecapReportingCurrency(household?.currency) });
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  /**
   * Get spending breakdown for a date range (internal version)
   * Returns raw data that will be transformed in getRecap
   */
  private async getSpendingInternal(
    householdId: string,
    userId: string,
    from: string,
    to: string,
    snapshot: SpendingBreakdownSnapshot,
  ): Promise<{
    total: Money;
    categories: Array<{
      categoryId: string;
      categoryName: string;
      amount: Money;
      percent: number;
    }>;
  }> {
    try {
      const result = await analyticsService.getSpendingBreakdown(
        householdId,
        userId,
        { from, to, groupBy: "category" },
        snapshot,
      );

      // Keep Money for the calculation and exact spending response.
      const categories = (result.items || [])
        .slice(0, 5) // Top 5 categories
        .map((item: SpendingBreakdownItem) => ({
          categoryId: item.entityId || item.id,
          categoryName: item.label,
          amount: toMoney(item.value, snapshot.currency),
          percent: Number(item.percent || 0),
        }));

      const total = toMoney(result.total, snapshot.currency);

      return { total, categories };
    } catch (error) {
      // OPS-006: the caller must distinguish missing FX from zero spending
      // and from unexpected read failures.
      logger.warn("Failed to fetch spending for weekly recap", { error });
      throw error;
    }
  }

  /**
   * Get upcoming recurring transactions
   */
  private async getUpcomingRecurring(
    recipient: HouseholdContext,
    from: string,
    to: string
  ): Promise<UpcomingBillsData> {
    try {
      // NEW-34: the read reaches `to` in household dates. A horizon measured
      // from the host clock to UTC midnight fell a day short of `to` for a
      // household behind UTC, dropping the bills due on the week's last date.
      const today = await readHouseholdToday(recipient.householdId);
      const upcoming = await recurringService.getUpcomingBills(
        recipient,
        Math.max(RECAP_WEEK_DAYS, daysBetween(today, to))
      );

      // Only bills due within the week: like the e-mail, a salary is not a bill.
      const filtered = upcoming.filter((bill: RecurringTransaction) => {
        const billDate = bill.nextDueDate;
        return bill.type === "expense" && billDate >= from && billDate <= to;
      });

      return formatUpcomingBills(filtered);
    } catch (error) {
      logger.warn("Failed to fetch upcoming recurring for weekly recap", {
        error,
      });
      throw error;
    }
  }
}

export const weeklyRecapService = new WeeklyRecapService();
