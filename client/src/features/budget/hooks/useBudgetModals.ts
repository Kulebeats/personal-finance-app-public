/**
 * useBudgetModals Hook
 *
 * Manages modal state and handlers for Budget page:
 * - BudgetEditModal
 * - ForecastEditModal
 * - MoveMoneyModal
 */

import { useState, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { useToast } from "@/hooks/use-toast";
import {
  useCreateBudget,
  useUpdateBudget,
  useUpdateBudgetForecast,
  useMoveBudgetAmount,
  type BudgetForecastEntry,
  type BudgetForecastPeriod,
} from "@/hooks/useBudgets";
import type { MoneyDto } from "@shared/money";
import type {
  BudgetCategory,
  BudgetGroup,
  BudgetEditData,
  ForecastEditData,
  ApplyScope,
} from "../types";
import {
  budgetCurrency,
  validCurrency,
  CURRENCY_UNKNOWN_MESSAGE,
  type BudgetDenomination,
} from "./budgetWriteCurrency";
import { unavailableBudgetFor, type UnavailableBudget } from "@/hooks/useUnavailableBudgets";
import { useDialogOpener } from "./useDialogOpener";
import { useCommitOutcome } from "./useCommitOutcome";

const NO_UNAVAILABLE_BUDGETS: ReadonlyArray<UnavailableBudget> = [];

interface MoveMoneyState {
  fromBudgetId: string;
  amount: string;
  year: number;
  month: number;
}

interface EditAuthority {
  operation: OperationLifetime | null;
  householdId?: string;
}

interface DatedEdit<T> {
  data: T;
  authority: EditAuthority;
  defaultApplyScope: ApplyScope;
}

interface BudgetEditDraft extends DatedEdit<BudgetEditData> {
  viewedPeriod: { year: number; month: number };
  currency?: string;
  withheldReason?: string;
  readUnavailableBudgets?: UseBudgetModalsOptions["readUnavailableBudgets"];
  canCommitProgress?: () => boolean;
}

type BudgetEditPayload = BudgetEditData & { applyScope: ApplyScope };

function isLiveOperation(operation: OperationLifetime | null) {
  return operation === captureOperationLifetime() && operation?.active !== false;
}

interface ForecastEditPayload {
  budgetId: string;
  year: number;
  month: number;
  amount: string;
  currency: string;
  applyScope: ApplyScope;
}

interface MoveMoneyPayload {
  fromBudgetId: string;
  toBudgetId: string;
  amount: string;
  applyScope: ApplyScope;
}

interface UseBudgetModalsOptions {
  selectedYear: number;
  selectedMonth: number;
  moveMoneyOptions: Array<{ id: string }>;
  /** Budgets for the selected period. */
  budgets?: ReadonlyArray<BudgetDenomination & { categoryId?: string | null }>;
  householdId?: string;
  defaultApplyScope?: ApplyScope;
  /** A new budget is created in the household currency; undefined while loading. */
  householdCurrency?: string;
  /** Budgets the server could not report; never create a second one over them. */
  unavailableBudgets?: ReadonlyArray<UnavailableBudget>;
  readUnavailableBudgets?: (year: number, month: number) => ReadonlyArray<UnavailableBudget> | undefined;
  canCommitProgress?: () => boolean;
  createBudget: ReturnType<typeof useCreateBudget>;
  updateBudget: ReturnType<typeof useUpdateBudget>;
  updateBudgetForecast: ReturnType<typeof useUpdateBudgetForecast>;
  moveBudgetAmount: ReturnType<typeof useMoveBudgetAmount>;
}

export function useBudgetModals({
  selectedYear,
  selectedMonth,
  moveMoneyOptions,
  budgets,
  householdId,
  defaultApplyScope = "all_future",
  householdCurrency,
  unavailableBudgets = NO_UNAVAILABLE_BUDGETS,
  readUnavailableBudgets,
  canCommitProgress,
  createBudget,
  updateBudget,
  updateBudgetForecast,
  moveBudgetAmount,
}: UseBudgetModalsOptions) {
  const { toast } = useToast();
  const operation = captureOperationLifetime();
  const expectedHousehold = operation?.expectations?.household;
  const editHousehold = householdId ?? expectedHousehold;
  const authority = useMemo(() => ({ operation, householdId: editHousehold }), [operation, editHousehold]);
  const viewedPeriod = useMemo(() => ({ year: selectedYear, month: selectedMonth }), [selectedYear, selectedMonth]);
  const canEdit = isLiveOperation(operation) && (expectedHousehold === undefined || editHousehold === expectedHousehold);

  const [budgetDraft, setBudgetDraft] = useState<BudgetEditDraft | null>(null);
  const [forecastDraft, setForecastDraft] = useState<DatedEdit<ForecastEditData> | null>(null);
  const budgetEdit = canEdit && budgetDraft?.authority === authority ? budgetDraft : null;
  const forecastEdit = canEdit && forecastDraft?.authority === authority ? forecastDraft : null;
  // Record the control that opened the dated Edit Budget dialog.
  const budgetEditOpener = useDialogOpener(budgetEdit !== null);
  const { begin: beginCommit, settle: settleCommit } = useCommitOutcome();
  const liveCurrency = validCurrency(householdCurrency);
  const activeEdits = useRef({ budgetEdit, forecastEdit, liveCurrency, viewedPeriod, readUnavailableBudgets });
  useLayoutEffect(() => {
    activeEdits.current = { budgetEdit, forecastEdit, liveCurrency, viewedPeriod, readUnavailableBudgets };
    if (budgetDraft && !budgetEdit) {
      settleCommit(false);
      setBudgetDraft(null);
    }
    if (forecastDraft && !forecastEdit) setForecastDraft(null);
    return () => {
      activeEdits.current = { budgetEdit: null, forecastEdit: null, liveCurrency: undefined, viewedPeriod, readUnavailableBudgets };
    };
  }, [budgetDraft, budgetEdit, forecastDraft, forecastEdit, liveCurrency, viewedPeriod, readUnavailableBudgets, settleCommit]);
  useLayoutEffect(() => () => settleCommit(false), [settleCommit]);
  const [moveMoneyDraft, setMoveMoneyDraft] = useState<MoveMoneyState | null>(null);
  const moveMoneyState = moveMoneyDraft?.year === selectedYear && moveMoneyDraft.month === selectedMonth
    ? moveMoneyDraft
    : null;
  const activeMove = useRef<MoveMoneyState | null>(null);
  useLayoutEffect(() => {
    activeMove.current = moveMoneyState;
    if (moveMoneyDraft && !moveMoneyState) setMoveMoneyDraft(null);
    return () => { activeMove.current = null; };
  }, [moveMoneyDraft, moveMoneyState]);

  // Never the display currency: an existing budget keeps its own currency and
  // a new one takes the household's. Unknown currency means nothing is sent.
  const writeCurrency = useCallback(
    (budgetId: string | undefined): string | undefined => {
      const resolved = budgetId ? budgetCurrency(budgets, budgetId) : validCurrency(householdCurrency);
      if (!resolved) {
        toast({
          title: "Budget not saved",
          description: budgetId ? CURRENCY_UNKNOWN_MESSAGE.existing : CURRENCY_UNKNOWN_MESSAGE.create,
          variant: "destructive",
        });
      }
      return resolved;
    },
    [budgets, householdCurrency, toast]
  );

  const handleForecastEdit = (
    budget: BudgetForecastEntry,
    period: BudgetForecastPeriod
  ) => {
    if (!canEdit || !isLiveOperation(operation) || (editHousehold && budget.householdId !== editHousehold)) return;
    const currencies = (period.amount ? [period.amount.currency] : [budget.currency, budget.amount?.currency])
      .filter((value): value is string => value !== undefined);
    const sourceCurrency = currencies.length && currencies.every(value => /^[A-Z]{3}$/.test(value) && value === currencies[0]) ? currencies[0] : null;
    const draft: DatedEdit<ForecastEditData> = {
      authority,
      defaultApplyScope,
      data: {
        budgetId: budget.id,
        budgetName: budget.name,
        year: period.year,
        month: period.month,
        amount: period.amount?.amount ?? "",
        currency: sourceCurrency,
      },
    };
    activeEdits.current.forecastEdit = draft;
    setForecastDraft(draft);
  };

  const handleMoveMoney = (item: BudgetCategory) => {
    const fromBudgetId = moveMoneyOptions[0]?.id || "";
    if (!fromBudgetId) return;
    const amount =
      item.remaining !== null && item.remaining < 0 ? Math.abs(item.remaining).toFixed(2) : "";
    setMoveMoneyDraft({ fromBudgetId, amount, year: selectedYear, month: selectedMonth });
  };

  const handleCommitItemBudget = (
    item: BudgetCategory,
    _group: BudgetGroup,
    value: number
  ): Promise<boolean> => {
    if (!canEdit || !isLiveOperation(operation) || !Number.isFinite(value) || canCommitProgress?.() === false) {
      return Promise.resolve(false);
    }
    const outcome = beginCommit();
    const budgetId = item.budgetId;
    const withheld = budgetId ? unavailableBudgets.find(row => row.id === budgetId)
      : unavailableBudgetFor(unavailableBudgets, { categoryId: item.id });
    // Capture the period's denomination and withholding classification with the chooser.
    const draft: BudgetEditDraft = {
      authority,
      defaultApplyScope,
      viewedPeriod,
      currency: budgetId ? budgetCurrency(budgets, budgetId) : liveCurrency,
      withheldReason: withheld?.reason.message,
      readUnavailableBudgets,
      canCommitProgress,
      data: {
        budgetId,
        categoryId: item.id,
        categoryName: item.name,
        year: selectedYear,
        month: selectedMonth,
        amount: value.toFixed(2),
      },
    };
    activeEdits.current.budgetEdit = draft;
    setBudgetDraft(draft);
    return outcome;
  };

  // A dismissal from an older dialog must not clear a newer one.
  const closeBudgetEdit = useCallback(() => {
    if (!budgetEdit || activeEdits.current.budgetEdit !== budgetEdit) return;
    activeEdits.current.budgetEdit = null;
    settleCommit(false);
    setBudgetDraft(current => current === budgetEdit ? null : current);
  }, [budgetEdit, settleCommit]);
  const closeForecastEdit = useCallback(() => {
    if (!forecastEdit || activeEdits.current.forecastEdit !== forecastEdit) return;
    activeEdits.current.forecastEdit = null;
    setForecastDraft(current => current === forecastEdit ? null : current);
  }, [forecastEdit]);
  const closeMoveMoneyModal = useCallback(() => setMoveMoneyDraft(null), []);

  // Budget Edit Save Handler
  const handleBudgetEditSave = useCallback(
    (payload: BudgetEditPayload) => {
      if (!budgetEdit) return;
      const isCurrent = () => activeEdits.current.budgetEdit === budgetEdit && isLiveOperation(budgetEdit.authority.operation);
      const { budgetId, categoryId, categoryName, year, month } = budgetEdit.data;
      if (!isCurrent() || payload.budgetId !== budgetId || payload.categoryId !== categoryId ||
          payload.year !== year || payload.month !== month) return;
      const canUseProgress = () => activeEdits.current.viewedPeriod !== budgetEdit.viewedPeriod || canCommitProgress?.() !== false;
      if (!canUseProgress()) return;
      // Progress is month-scoped. After a period change it cannot confirm
      // that creating a new category budget would not duplicate a parent.
      if (!budgetId && (budgetEdit.viewedPeriod !== viewedPeriod || !budgets ||
          budgets.some(budget => budget.categoryId === categoryId))) {
        toast({
          title: "Budget not saved",
          description: "Review the current budget in the month you want to set and reopen the editor.",
          variant: "destructive",
        });
        return;
      }
      const isOriginWithheld = (targetBudgetId: string | undefined) => {
        const originalUnavailable = activeEdits.current.readUnavailableBudgets?.(year, month) ??
          budgetEdit.readUnavailableBudgets?.(year, month) ??
          (budgetEdit.viewedPeriod === viewedPeriod ? unavailableBudgets : NO_UNAVAILABLE_BUDGETS);
        const withheld = targetBudgetId ? originalUnavailable.find(row => row.id === targetBudgetId)
          : unavailableBudgetFor(originalUnavailable, { categoryId });
        const reason = withheld?.reason.message ?? budgetEdit.withheldReason;
        if (reason === undefined) return false;
        toast({ title: "Budget not saved", description: reason, variant: "destructive" });
        return true;
      };
      if (isOriginWithheld(budgetId)) return;
      // A confirmation may span a refresh, but an existing row must still
      // identify the same category budget in the refreshed period.
      if (budgetId && budgetEdit.viewedPeriod === viewedPeriod && budgetEdit.canCommitProgress?.() === false &&
          (!budgets?.some(budget => budget.id === budgetId && budget.categoryId === categoryId) ||
            budgetCurrency(budgets, budgetId) !== budgetEdit.currency)) {
        toast({
          title: "Budget not saved",
          description: "The budget changed. Reopen the editor to review the current amount.",
          variant: "destructive",
        });
        return;
      }
      const currentCurrency = activeEdits.current.liveCurrency;
      if (!budgetId && (!currentCurrency || (budgetEdit.currency && budgetEdit.currency !== currentCurrency))) {
        toast({
          title: "Budget not saved",
          description: currentCurrency
            ? "The household currency changed. Reopen the budget editor to enter the amount in the current currency."
            : "The household currency is unavailable. Reopen the budget editor once it is available.",
          variant: "destructive",
        });
        return;
      }
      const currency = budgetId ? budgetEdit.currency : currentCurrency;
      if (!currency) {
        toast({ title: "Budget not saved", description: CURRENCY_UNKNOWN_MESSAGE.existing, variant: "destructive" });
        return;
      }
      const { applyScope } = payload;
      const amount: MoneyDto = { amount: payload.amount, currency };
      const finishBudgetEdit = () => {
        if (!isCurrent()) return;
        activeEdits.current.budgetEdit = null;
        settleCommit(true);
        setBudgetDraft(current => current === budgetEdit ? null : current);
      };
      const applyForecastUpdate = (targetBudgetId: string) => {
        if (!isCurrent() || !canUseProgress() || isOriginWithheld(targetBudgetId)) return;
        updateBudgetForecast.mutate(
          {
            id: targetBudgetId,
            data: { year, month, amount, applyScope, months: applyScope === "all_future" ? 12 : undefined },
          },
          { onSuccess: finishBudgetEdit }
        );
      };

      if (!budgetId) {
        // "This month only" is one create with that month's limit and no
        // recurring default; the server writes both together (A-16).
        const onlyFor = applyScope === "this_month" ? { year, month } : undefined;
        createBudget.mutate(
          {
            name: categoryName,
            categoryId,
            amount,
            period: "monthly",
            ...(onlyFor ? { onlyFor } : {}),
          },
          {
            onSuccess: (created: { id: string }) =>
              onlyFor ? finishBudgetEdit() : applyForecastUpdate(created.id),
          }
        );
        return;
      }

      if (applyScope === "all_future") {
        updateBudget.mutate(
          { id: budgetId, data: { amount } },
          { onSuccess: () => applyForecastUpdate(budgetId) }
        );
        return;
      }
      applyForecastUpdate(budgetId);
    },
    [budgetEdit, budgets, viewedPeriod, createBudget, updateBudget, updateBudgetForecast,
      canCommitProgress, unavailableBudgets, settleCommit, toast]
  );

  // Forecast Edit Save Handler
  const handleForecastEditSave = useCallback(
    (payload: ForecastEditPayload) => {
      if (!forecastEdit || activeEdits.current.forecastEdit !== forecastEdit ||
          !isLiveOperation(forecastEdit.authority.operation)) return;
      const { budgetId, year, month } = forecastEdit.data;
      if (payload.budgetId !== budgetId || payload.year !== year || payload.month !== month) return;
      const currency = validCurrency(forecastEdit.data.currency ?? payload.currency);
      if (!currency) return;
      updateBudgetForecast.mutate(
        {
          id: budgetId,
          data: {
            year,
            month,
            amount: { amount: payload.amount, currency },
            applyScope: payload.applyScope,
            months: payload.applyScope === "all_future" ? 12 : undefined,
          },
        },
        { onSuccess: closeForecastEdit }
      );
    },
    [forecastEdit, updateBudgetForecast, closeForecastEdit]
  );

  // Move Money Save Handler
  const handleMoveMoneySubmit = useCallback(
    (payload: MoveMoneyPayload) => {
      // The form's options and amounts came from its opening period.
      if (!moveMoneyState || activeMove.current !== moveMoneyState || canCommitProgress?.() === false) return;
      const currency = writeCurrency(payload.fromBudgetId);
      if (!currency) return;
      moveBudgetAmount.mutate(
        {
          ...payload,
          amount: { amount: payload.amount, currency },
          year: moveMoneyState.year,
          month: moveMoneyState.month,
          months: payload.applyScope === "all_future" ? 12 : undefined,
        },
        { onSuccess: () => setMoveMoneyDraft(current => current === moveMoneyState ? null : current) }
      );
    },
    [moveBudgetAmount, moveMoneyState, writeCurrency, canCommitProgress]
  );

  return {
    budgetEdit: budgetEdit?.data ?? null,
    budgetEditDefaultApplyScope: budgetEdit?.defaultApplyScope ?? defaultApplyScope,
    budgetEditOpener,
    forecastEdit: forecastEdit?.data ?? null,
    forecastEditDefaultApplyScope: forecastEdit?.defaultApplyScope ?? defaultApplyScope,
    moveMoneyState,
    handleForecastEdit,
    handleMoveMoney,
    handleCommitItemBudget,
    closeBudgetEdit,
    closeForecastEdit,
    closeMoveMoneyModal,
    handleBudgetEditSave,
    handleForecastEditSave,
    handleMoveMoneySubmit,
  };
}
