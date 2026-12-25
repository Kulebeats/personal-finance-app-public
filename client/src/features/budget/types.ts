/**
 * Budget Feature Module Types
 *
 * Shared type definitions for the budget feature.
 */

import type { ElementType } from "react";

// Re-export types from hooks
export type {
  BudgetWithProgress,
  BudgetForecastData,
} from "@/hooks/useBudgets";

/**
 * Budget category representing a single budgeted category line item.
 */
export interface BudgetCategory {
  id: string;
  name: string;
  icon: ElementType;
  budget: number | null;
  /** Identifies a single local limit edit until a save, cancellation, or newer edit replaces it. */
  budgetDraft?: symbol;
  actual: number | null;
  remaining: number | null;
  /** Unspent (or, below zero, overspent) money brought in from earlier months. */
  carried?: number;
  budgetId?: string;
  coverage?: "group" | "unavailable";
  currency?: string | null;
  /** The budget's own rollover flag; undefined when the dialog cannot change it. */
  rolloverEnabled?: boolean;
  /** The budget whose flag the dialog changes. Unlike `budgetId`, it is also set
   * for a budget that is set aside because of its rollover. */
  rolloverBudgetId?: string;
  /** Why rollover keeps this budget off the page. */
  rolloverWithheldReason?: string;
}

/**
 * Budget group containing multiple categories.
 */
export interface BudgetGroup {
  id: string;
  name: string;
  type: "income" | "expense" | "savings" | "debt";
  items: BudgetCategory[];
  expanded?: boolean;
  budget?: number | null;
  /** A configured limit omitted from progress because it could not be reported. */
  hasWithheldLimit?: boolean;
  /** Unsaved input, kept separate from the reported limit. */
  budgetDraft?: number;
  /** The inline editor's native unit. Null means the editor is withheld. */
  budgetEditCurrency?: string | null;
  budgetEditPending?: boolean;
  isFlexible?: boolean;
  budgetId?: string;
  budgetMode?: "by_category" | "by_group";
  isGroupBudget?: boolean;
  /** Reported group spending, independent of any category rows. */
  actual?: number;
  actualIncomplete?: boolean;
  /** What the group's own budget brought in from earlier months; category carries stay on the items. */
  carried?: number;
  currency?: string | null;
}

/**
 * Selected item for detail modal.
 */
export interface SelectedItem {
  groupId: string;
  itemId: string;
  item: BudgetCategory;
  groupName: string;
}

/**
 * Budget settings configuration.
 */
export interface BudgetSettings {
  budgetSystem: "flex" | "category";
  defaultApplyScope: "this_month" | "all_future";
}

/**
 * Apply scope for budget changes.
 */
export type ApplyScope = "this_month" | "all_future";

/**
 * Move money payload.
 */
export interface MoveMoneyPayload {
  fromBudgetId: string;
  toBudgetId: string;
  amount: string;
  applyScope: ApplyScope;
}

/**
 * Budget edit data for modals.
 */
export interface BudgetEditData {
  budgetId?: string;
  categoryId: string;
  categoryName: string;
  year: number;
  month: number;
  amount: string;
}

/**
 * Forecast edit data for modals.
 */
export interface ForecastEditData {
  budgetId: string;
  budgetName: string;
  year: number;
  month: number;
  amount: string;
  currency: string | null;
}

/**
 * Default empty groups for initial state.
 */
export const initialGroups: BudgetGroup[] = [];
