/**
 * useBudgetPageData Hook
 *
 * Manages budget page state and data transformations.
 */

import { useState, useEffect, useLayoutEffect, useMemo } from "react";
import { useLocation } from "wouter";
import { useIsMobile } from "@/hooks/use-mobile";
import { useFormatters } from "@/contexts/SettingsContext";
import { useCalendarYearMonth } from "@/lib/calendarZone";
import { useCategories, useHousehold, type Category, type CategoryGroup } from "@/hooks/use-settings";
import { useGoals } from "@/hooks/useGoals";
import {
  useBudgetProgress,
  useBudgetSettings,
  useUpdateBudgetSettings,
  useRecalculateBudgets,
  useClearBudgets,
  useUpdateBudget,
  useCreateBudget,
  useBudgetForecast,
  useUpdateBudgetForecast,
  useMoveBudgetAmount,
} from "@/hooks/useBudgets";
import { useBudgetGroups } from "./useBudgetGroups";
import { useUnavailableBudgets } from "@/hooks/useUnavailableBudgets";
import { useUnbudgetedSpend } from "@/hooks/useUnbudgetedSpend";
import { commonBudgetCurrency } from "../budgetMoneyDisplay";
import { validCurrency } from "./budgetWriteCurrency";
import type { SelectedItem, ApplyScope } from "../types";

const noCategories: Category[] = [];
const noCategoryGroups: CategoryGroup[] = [];

export function useBudgetPageData() {
  const currentPeriod = useCalendarYearMonth();
  const { year: todayYear, month: todayMonth } = currentPeriod;
  const isMobile = useIsMobile();
  const [, setLocation] = useLocation();
  const { currency } = useFormatters();
  // Budget writes use the household currency, never the display currency.
  const household = useHousehold().data?.household;
  const householdCurrency = household?.currency;

  // Follow the household calendar until the member navigates to a specific period.
  const [manualPeriod, setManualPeriod] = useState<{ year: number; month: number } | null>(null);
  const { year: selectedYear, month: selectedMonth } = manualPeriod ?? currentPeriod;
  const periodKey = `${selectedYear}-${selectedMonth}`;

  const categoriesQuery = useMemo(
    () => ({
      includeArchived: false,
      includeStats: true,
      month: selectedMonth,
      year: selectedYear,
    }),
    [selectedMonth, selectedYear],
  );

  // API Integration
  const {
    data: apiBudgets,
    isLoading,
    error,
  } = useBudgetProgress(selectedYear, selectedMonth);
  const unavailableBudgets = useUnavailableBudgets(selectedYear, selectedMonth);
  const unbudgetedSpend = useUnbudgetedSpend(selectedYear, selectedMonth);
  const displayedAmounts = [
    ...(apiBudgets ?? []).flatMap(({ amount, spent, remaining }) => [amount, spent, remaining]),
    unbudgetedSpend.income, unbudgetedSpend.expense,
  ].filter(amount => amount != null);
  const reportingCurrency = displayedAmounts.length ? commonBudgetCurrency(displayedAmounts) : validCurrency(householdCurrency) ?? null;
  const { data: categoriesData, isLoading: categoriesLoading } =
    useCategories(categoriesQuery);
  const { data: goals } = useGoals({
    includeArchived: false,
    includeCompleted: false,
  });
  const { data: budgetSettings } = useBudgetSettings();
  const updateBudgetSettings = useUpdateBudgetSettings();
  const recalculateBudgets = useRecalculateBudgets();
  const clearBudgets = useClearBudgets();
  const createBudget = useCreateBudget();
  const updateBudget = useUpdateBudget();
  const updateBudgetForecast = useUpdateBudgetForecast();
  const moveBudgetAmount = useMoveBudgetAmount();

  const [viewMode, setViewMode] = useState<"budget" | "forecast">("budget");
  const [timeframe, setTimeframe] = useState<"monthly" | "yearly">("monthly");
  const [detail, setDetail] = useState<{ periodKey: string; item: SelectedItem } | null>(null);
  const selectedItem = detail?.periodKey === periodKey ? detail.item : null;
  const setSelectedItem = (item: SelectedItem | null) => setDetail(item ? { periodKey, item } : null);
  useLayoutEffect(() => {
    setDetail(current => current?.periodKey === periodKey ? current : null);
  }, [periodKey]);
  const [budgetSystem, setBudgetSystem] = useState<"flex" | "category">("flex");
  const [defaultApplyScope, setDefaultApplyScope] =
    useState<ApplyScope>("all_future");
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isWalkthroughActive, setIsWalkthroughActive] = useState(false);
  const [summaryTab, setSummaryTab] = useState<
    "summary" | "income" | "expenses"
  >("summary");
  const [showUnbudgetedForecast, setShowUnbudgetedForecast] = useState(false);

  const forecastMonths = timeframe === "yearly" ? 12 : 8;
  const forecastQuery = useBudgetForecast(
    selectedYear,
    selectedMonth,
    forecastMonths,
  );
  const categories = categoriesData?.categories ?? noCategories;
  const categoryGroups = categoriesData?.groups ?? noCategoryGroups;
  const contributionGoals =
    goals?.filter(
      (goal) =>
        goal.type === "save_up" && !goal.isArchived && !goal.isCompleted,
    ) || [];

  // Mobile restriction for forecast
  useEffect(() => {
    if (isMobile && viewMode === "forecast") {
      setViewMode("budget");
    }
  }, [isMobile, viewMode]);

  // Sync budget settings
  useEffect(() => {
    if (!budgetSettings) return;
    setBudgetSystem(budgetSettings.budgetSystem);
    setDefaultApplyScope(budgetSettings.defaultApplyScope);
  }, [budgetSettings]);

  // Use the new hook for group management and calculations
  const {
    groups,
    displayGroups,
    flexBudgetDraft,
    flexBudgetOption,
    flexBudget,
    showUnbudgetedBySection,
    toggleUnbudgetedSection,
    totalIncomeBudget,
    totalIncomeActual,
    totalExpenseBudget,
    totalExpenseActual,
    incomeRemaining,
    expenseRemaining,
    toggleGroup,
    addItemToGroup,
    updateItem,
    updateGroupBudget,
    commitGroupBudget,
  } = useBudgetGroups({
    apiBudgets,
    categories,
    categoryGroups,
    budgetSystem,
    isBudgetView: viewMode === "budget" && budgetSettings?.budgetSystem === "flex" &&
      !isLoading && !error && (categoriesLoading || categoryGroups.length > 0),
    householdId: household?.id,
    selectedYear,
    selectedMonth,
    householdCurrency,
    reportingCurrency,
    unavailableBudgets,
    unbudgetedSpend,
    createBudget,
    setLocation,
  });

  const incomeGroups = displayGroups.filter((g) => g.type === "income");
  const expenseGroupsDisplay = displayGroups.filter(
    (g) => g.type === "expense",
  );
  const savingsGroups = displayGroups.filter((g) => g.type === "savings");
  const debtGroups = displayGroups.filter((g) => g.type === "debt");

  const headerLabel =
    timeframe === "yearly"
      ? `${selectedYear}`
      : new Date(selectedYear, selectedMonth - 1, 1).toLocaleString("en-US", {
          month: "long",
          year: "numeric",
        });

  const budgetOptions = apiBudgets
    ? apiBudgets.map((budget) => ({
        id: budget.id,
        name: budget.name,
        isFlexBucket: budget.isFlexBucket,
      }))
    : [];

  const moveMoneyOptions =
    budgetSystem === "flex"
      ? budgetOptions
      : budgetOptions.filter((budget) => !budget.isFlexBucket);

  const moveMoneyDisabledReason =
    moveMoneyOptions.length === 0
      ? "No budgets available to move."
      : budgetSystem === "flex" && !flexBudgetOption
        ? "Flexible budget is not set up yet."
        : undefined;
  const moveMoneyFromLocked =
    budgetSystem === "flex" && Boolean(flexBudgetOption);

  const shiftMonth = (delta: number) => {
    const step = timeframe === "yearly" ? 12 : 1;
    let nextYear = selectedYear;
    let nextMonth = selectedMonth + delta * step;
    if (nextMonth < 1) {
      nextMonth = 12;
      nextYear -= 1;
    }
    if (nextMonth > 12) {
      nextMonth = 1;
      nextYear += 1;
    }
    setManualPeriod({ year: nextYear, month: nextMonth });
  };

  const resetToToday = () => {
    setManualPeriod(null);
  };

  return {
    // State
    isLoading,
    error,
    categoriesLoading,
    categories,
    categoryGroups,
    isMobile,
    todayYear,
    todayMonth,
    selectedYear,
    selectedMonth,
    periodKey,
    viewMode,
    setViewMode,
    timeframe,
    setTimeframe,
    headerLabel,
    selectedItem,
    setSelectedItem,
    budgetSystem,
    defaultApplyScope,
    isSettingsOpen,
    setIsSettingsOpen,
    isWalkthroughActive,
    setIsWalkthroughActive,
    summaryTab,
    setSummaryTab,
    showUnbudgetedBySection,
    showUnbudgetedForecast,
    setShowUnbudgetedForecast,
    flexBudgetDraft,

    // Groups
    groups,
    displayGroups,
    incomeGroups,
    expenseGroups: expenseGroupsDisplay,
    unbudgetedSpend,
    savingsGroups,
    debtGroups,

    // Totals
    totalIncomeBudget,
    totalIncomeActual,
    totalExpenseBudget,
    totalExpenseActual,
    incomeRemaining,
    expenseRemaining,

    // Actions
    toggleGroup,
    addItemToGroup,
    updateItem,
    updateGroupBudget,
    commitGroupBudget,
    toggleUnbudgetedSection,
    shiftMonth,
    resetToToday,
    setLocation,

    // Mutations
    updateBudgetSettings,
    recalculateBudgets,
    clearBudgets,
    createBudget,
    updateBudget,
    updateBudgetForecast,
    moveBudgetAmount,

    // Goals & Forecast
    contributionGoals,
    forecastQuery,

    // Move Money
    budgetOptions,
    moveMoneyOptions,
    moveMoneyDisabledReason,
    moveMoneyFromLocked,
    flexBudgetOption,
    currency,
    householdId: household?.id,
    householdCurrency,
    reportingCurrency,
    apiBudgets,
    unavailableBudgets,
  };
}
