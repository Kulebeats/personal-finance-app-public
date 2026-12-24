/**
 * Weekly Recap Module - Shared Types
 *
 * Shared type definitions for client-server contract alignment.
 * These types ensure consistent data structure between server responses
 * and client expectations.
 *
 * @module shared/weekly-recap
 */

import type { MoneyDto } from "./money";

// ============================================================================
// Step Enum (aligned between client and server)
// ============================================================================

/**
 * Weekly recap wizard steps.
 * Note: "wrap-up" is the final step, but server validation accepts both
 * "wrap-up" and "overall" for backward compatibility.
 */
export type WeeklyRecapStep =
  | "welcome"
  | "net-worth"
  | "spending"
  | "recurring"
  | "goals"
  | "wrap-up";

/**
 * Server-side feedback step enum (includes legacy "overall" value)
 */
export type WeeklyRecapFeedbackStep =
  | "net-worth"
  | "spending"
  | "recurring"
  | "goals"
  | "wrap-up"
  | "overall";

// ============================================================================
// Spending Data Types
// ============================================================================

/**
 * Category spending item in weekly recap.
 * Uses "name" (not "categoryName") for consistency with client expectations.
 */
export interface CategorySpending {
  /** Category identifier */
  categoryId: string;
  /** Category display name (aligned: use "name" not "categoryName") */
  name: string;
  /** Spending amount in the category */
  amount: number;
  /** Exact category amount and denomination from the spending report. Legacy recaps may omit this. */
  amountMoney?: MoneyDto;
  /** Percentage of total spending */
  percent: number;
}

/**
 * Spending data section of weekly recap.
 * Uses "topCategories" (not "categories") for consistency.
 */
export interface SpendingData {
  /** Total spending for the week */
  total: number;
  /** Exact weekly total and denomination from the spending report. Legacy recaps may omit this. */
  totalMoney?: MoneyDto;
  /** Top spending categories (aligned: use "topCategories" not "categories") */
  topCategories: CategorySpending[];
  /** Whether there is any spending data available */
  hasData: boolean;
  /** Percentage change from previous week; null when the previous week had no spending to compare with. */
  changePercent?: number | null;
  /** Daily spending trend data */
  trend?: Array<{ date: string; amount: number }>;
}

// ============================================================================
// Net Worth Data Types
// ============================================================================

/**
 * Trend direction for net worth changes.
 */
export type TrendDirection = "up" | "down" | "steady";

/**
 * Net worth data section of weekly recap.
 */
export interface NetWorthData {
  /** Snapshot coverage; legacy numeric fixtures may omit this field. */
  status?: "available" | "partial" | "unavailable";
  currency?: string | null;
  asOf?: string | null;
  previousAsOf?: string | null;
  currentMoney?: MoneyDto | null;
  previousMoney?: MoneyDto | null;
  changeMoney?: MoneyDto | null;
  /** Current net worth value */
  current: number | null;
  /** Previous week's net worth value */
  previous: number | null;
  /** Net worth change from previous week */
  change: number | null;
  /** Percentage change from previous week */
  changePercent: number | null;
  /** Daily net worth series data */
  series: Array<{ date: string; value: number; currency?: string }>;
  /** Trend direction indicator */
  trend: TrendDirection | null;
}

// ============================================================================
// Recurring Data Types
// ============================================================================

/**
 * Upcoming recurring transaction item.
 * Uses "dueDate" (not "date") for consistency with client expectations.
 */
export interface UpcomingRecurring {
  /** Recurring transaction identifier */
  id: string;
  /** Recurring transaction name */
  name: string;
  /** Transaction amount (number, not string) */
  amount: number;
  /** Due date in YYYY-MM-DD format (aligned: use "dueDate" not "date") */
  dueDate: string;
  /** Frequency of the recurring transaction */
  frequency: string;
}

/**
 * Recurring transactions data section of weekly recap.
 */
export interface RecurringData {
  /** List of upcoming recurring transactions */
  upcoming: UpcomingRecurring[];
  /** Count of upcoming transactions */
  count: number;
  /** Total amount of upcoming transactions */
  totalAmount: number;
}

/** Why the upcoming bills have no total. */
export type RecapBillTotalGap = "CURRENCY_UNRECORDED" | "AMOUNT_TYPE_UNRECORDED";

/** One upcoming bill with what is known about its currency (OPS-006). */
export interface UpcomingBill extends UpcomingRecurring {
  /** Exact amount in the bill's proven currency; null when no record proves it, and then `amount` has no unit. */
  amountMoney: MoneyDto | null;
  /** "fixed", "variable" (the amount is an estimate), or null when unrecorded. */
  amountType: string | null;
}

/** The week's upcoming bills, each in its own proven currency (OPS-006). */
export interface UpcomingBillsData {
  upcoming: UpcomingBill[];
  count: number;
  /** Exact total in the bills' one proven currency; null with no bills or no honest total. */
  totalMoney: MoneyDto | null;
  /** Whether the total counts an estimated bill. Sent with a total. */
  totalIsEstimate?: boolean;
  /** Sent when there are bills but no total. */
  totalUnavailableReason?: RecapBillTotalGap;
}

// ============================================================================
// Weekly Recap Response Types
// ============================================================================

/**
 * Complete weekly recap data structure.
 * This is the main response type returned by GET /api/weekly-recap.
 */
export interface WeeklyRecapData {
  /** Start date of the week (YYYY-MM-DD) */
  weekStart: string;
  /** End date of the week (YYYY-MM-DD) */
  weekEnd: string;
  /** Net worth data for the week */
  netWorth: NetWorthData;
  /** Spending data for the week */
  spending: SpendingData;
  /**
   * The week's upcoming bills. This is the field to read. It is absent only
   * from a server older than this field (a rollback); then show no figures.
   */
  upcomingBills?: UpcomingBillsData;
  /**
   * Kept only for browser tabs opened before `upcomingBills` existed; no current
   * code may read it, and it can be removed in a later release. Those tabs print
   * every amount as exact and in the display currency they last loaded, so they
   * cannot show any bill honestly. It is therefore null whenever a bill is due
   * (they then hide the figures) and a plain zero when none is.
   */
  recurring: RecurringData | null;
  /**
   * Which sections the recipient chose to receive (OPS-007). The server always
   * sends it; a reader treats an absent value as every section included.
   */
  sections?: RecapSections;
}

/** Saved recap content toggles, as they govern one generated recap. */
export interface RecapSections {
  goals: boolean;
  recurring: boolean;
}

/**
 * API response wrapper for weekly recap endpoint.
 */
export interface WeeklyRecapResponse {
  success: boolean;
  data: WeeklyRecapData;
}

/** An unpriceable week withholds both representations of the spending total. */
export type RecapHistorySpending =
  | { spending: number; spendingMoney?: MoneyDto }
  | { spending: null; spendingMoney: null; spendingUnavailableReason: "MISSING_FX_RATE" | "FINANCIAL_DATA_UNAVAILABLE" };

export interface WeeklyRecapHistoryData {
  history: Array<{
    weekStart: string;
    weekEnd: string;
    summary: { netWorth: NetWorthData } & RecapHistorySpending;
  }>;
}

/** Stored section evidence stays internal. A reader must validate and authorize it before release. */
type RecapCaptureSection =
  | { status: "available"; facts: Record<string, unknown>; provenance: Record<string, unknown> }
  | { status: "unavailable"; reason: "MISSING_FX_RATE" | "FINANCIAL_DATA_UNAVAILABLE" };

export interface RecapPeriodCaptureSections {
  netWorth: RecapCaptureSection;
  spending: RecapCaptureSection;
  recurring?: RecapCaptureSection;
  goals?: RecapCaptureSection;
}

// ============================================================================
// Feedback Types
// ============================================================================

/**
 * Feedback submission for a weekly recap step.
 */
export interface WeeklyRecapFeedback {
  /** The step being rated (aligned enum) */
  step: WeeklyRecapFeedbackStep;
  /** User's feedback sentiment */
  feedback: "positive" | "negative";
  /** Start date of the week */
  weekStart: string;
  /** End date of the week */
  weekEnd: string;
}

// ============================================================================
// Settings Types
// ============================================================================

/**
 * Weekly recap user settings.
 */
export interface WeeklyRecapSettings {
  /** Whether weekly recap is enabled */
  enabled: boolean;
  /** Whether email notifications are enabled */
  emailEnabled?: boolean;
  /** Day of week to show recap (0 = Sunday, 6 = Saturday) */
  dayOfWeek: number;
  /** Whether to include goals progress */
  includeGoals: boolean;
  /** Whether to include recurring transactions */
  includeRecurring: boolean;
}
