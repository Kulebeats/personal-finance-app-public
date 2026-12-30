/**
 * useBudgetPageData Hook
 *
 * Manages budget page state and data transformations.
 */

import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useLocation } from "wouter";
import { useIsMobile } from "@/hooks/use-mobile";
import { useFormatters } from "@/contexts/SettingsContext";
import { householdCalendarToday, useCalendarYearMonth } from "@/lib/calendarZone";
import { useBudgetRecognitionDay } from "./useBudgetRecognitionDay";
import { useCategories, useHousehold, type Category, type CategoryGroup } from "@/hooks/use-settings";
import { useGoals } from "@/hooks/useGoals";
import { useQueryClient } from "@tanstack/react-query";
import {
  budgetKeys,
  type BudgetSettings,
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
import { budgetCurrency, validCurrency } from "./budgetWriteCurrency";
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
  const { day, recognitionDay } = useBudgetRecognitionDay();
  const progressQuery = useBudgetProgress(selectedYear, selectedMonth, recognitionDay);
  const { data: apiBudgets, error, refetch: refetchProgress } = progressQuery;
  const isLoading = progressQuery.isPending || progressQuery.isLoading;
  const unavailableBudgets = useUnavailableBudgets(selectedYear, selectedMonth, recognitionDay);
  const unbudgetedSpend = useUnbudgetedSpend(selectedYear, selectedMonth, recognitionDay);

  const progress = useMemo(() => apiBudgets === undefined || error ? undefined : {
    periodKey, apiBudgets, unavailableBudgets, unbudgetedSpend,
  }, [apiBudgets, error, periodKey, unavailableBudgets, unbudgetedSpend]);
  const lastProgress = useRef<typeof progress>(undefined);
  useLayoutEffect(() => {
    if (progress) lastProgress.current = progress;
  }, [progress]);
  // Keep the editor's last known targets while the same period reloads.
  // Only the current read is admitted for display and writes.
  const editorProgress = progress ?? (lastProgress.current?.periodKey === periodKey ? lastProgress.current : undefined);
  const progressScope = useMemo(() => ({ recognitionDay, periodKey }), [recognitionDay, periodKey]);
  const activeProgress = useRef<typeof progressScope | null>(null);
  useLayoutEffect(() => {
    activeProgress.current = progress ? progressScope : null;
    return () => { activeProgress.current = null; };
  }, [progress, progressScope]);
  const canCommitProgress = () => activeProgress.current === progressScope && householdCalendarToday() === day;
  const displayedAmounts = [
    ...(editorProgress?.apiBudgets ?? []).flatMap(({ amount, spent, remaining }) => [amount, spent, remaining]),
    editorProgress?.unbudgetedSpend.income, editorProgress?.unbudgetedSpend.expense,
  ].filter(amount => amount != null);
  const reportingCurrency = displayedAmounts.length ? commonBudgetCurrency(displayedAmounts) : validCurrency(householdCurrency) ?? null;
  const { data: categoriesData, isLoading: categoriesLoading } =
    useCategories(categoriesQuery);
  const { data: goals } = useGoals({
    includeArchived: false,
    includeCompleted: false,
  });
  const { data: budgetSettings, isError: isSettingsError, fetchStatus: settingsFetch, isStale: isSettingsStale } = useBudgetSettings();
  const queryClient = useQueryClient();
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
  // Known only while the last read stands: after a save the old settings stay cached until the read
  // that replaces them succeeds. The result does not carry isInvalidated; the other fields change with it.
  const confirmedBudgetSystem = useMemo(() =>
    isSettingsError || queryClient.getQueryState(budgetKeys.settings())?.isInvalidated ? undefined : budgetSettings?.budgetSystem,
  [queryClient, budgetSettings, isSettingsError, settingsFetch, isSettingsStale]);
  // A click can come before that change renders, so a move reads the cache once more.
  const canMoveOnSettings = () => {
    const state = queryClient.getQueryState<BudgetSettings>(budgetKeys.settings());
    return state?.status === "success" && !state.isInvalidated && state.data?.budgetSystem === confirmedBudgetSystem;
  };
  // Shown while the settings are unknown; moving money waits for the real ones.
  const budgetSystem = budgetSettings?.budgetSystem ?? "flex";
  const defaultApplyScope: ApplyScope = budgetSettings?.defaultApplyScope ?? "all_future";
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
    restoreItemBudget,
    updateGroupBudget,
    commitGroupBudget,
  } = useBudgetGroups({
    apiBudgets: editorProgress?.apiBudgets,
    categories,
    categoryGroups,
    budgetSystem,
    isBudgetView: viewMode === "budget" && budgetSettings?.budgetSystem === "flex" &&
      !!editorProgress && (categoriesLoading || categoryGroups.length > 0),
    householdId: household?.id,
    selectedYear,
    selectedMonth,
    householdCurrency,
    reportingCurrency,
    unavailableBudgets: editorProgress?.unavailableBudgets,
    unbudgetedSpend,
    canCommitProgress,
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

  const editorBudgets = editorProgress?.apiBudgets;
  const budgetOptions = editorBudgets
    ? editorBudgets.map((budget) => ({
        id: budget.id,
        name: budget.name,
        isFlexBucket: budget.isFlexBucket,
        currency: budgetCurrency(editorBudgets, budget.id),
      }))
    : [];

  const moveMoneyOptions =
    budgetSystem === "flex"
      ? budgetOptions
      : budgetOptions.filter((budget) => !budget.isFlexBucket);

  const moveMoneyDisabledReason =
    !progress
      ? "Budget progress could not be confirmed. Try again after it loads."
      : !confirmedBudgetSystem
        ? "Your budget settings could not be confirmed. Try again after they load."
      : moveMoneyOptions.length === 0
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
    recognitionDay,
    canCommitProgress,
    refetchProgress,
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
    confirmedBudgetSystem,
    canMoveOnSettings,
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
    restoreItemBudget,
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
