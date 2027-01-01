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
import { userErrorMessage } from "@/lib/errorCopy";
import {
  useCreateBudget,
  useUpdateBudget,
  useUpdateBudgetForecast,
  useMoveBudgetAmount,
  type Budget,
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
const SETTINGS_RETRY_MESSAGE = "Your budget settings could not be confirmed. Try again after they load.";
const PROGRESS_RETRY_MESSAGE = "Budget progress could not be confirmed. Try again after it loads.";
const CHANGED_BUDGET_MESSAGE = "The budget changed. Reopen the editor to review the current amount.";

interface MoveMoneyState {
  authority: EditAuthority;
  defaultApplyScope: ApplyScope;
  /** The budget system and flex budget it was opened on; the draft ends when either changes. */
  sourceRule: string;
  /** Empty until the user picks a source for an overspent budget. */
  fromBudgetId: string;
  toBudgetId: string;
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
  restore: () => void;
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
  moveMoneyOptions: Array<{ id: string; isFlexBucket?: boolean }>;
  /** Budgets for the selected period. */
  budgets?: ReadonlyArray<BudgetDenomination & { categoryId?: string | null; householdId?: string }>;
  householdId?: string;
  defaultApplyScope?: ApplyScope;
  /** A new budget is created in the household currency; undefined while loading. */
  householdCurrency?: string;
  /** Budgets the server could not report; never create a second one over them. */
  unavailableBudgets?: ReadonlyArray<UnavailableBudget>;
  readUnavailableBudgets?: (year: number, month: number) => ReadonlyArray<UnavailableBudget> | undefined;
  canCommitProgress?: () => boolean;
  recognitionDay?: string;
  /** The household's budget system once its settings are read; money is not moved on a guess. */
  confirmedBudgetSystem?: "flex" | "category";
  /** Whether those settings still stand at the moment of a click. */
  canMoveOnSettings?: () => boolean;
  restoreItemBudget?: (item: BudgetCategory, value: number) => void;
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
  recognitionDay,
  confirmedBudgetSystem,
  canMoveOnSettings,
  restoreItemBudget,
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
  const currentEditState = useMemo(() => ({
    budgetEdit, forecastEdit, liveCurrency, viewedPeriod, readUnavailableBudgets,
    unavailableBudgets, budgets, canCommitProgress, recognitionDay,
  }), [budgetEdit, forecastEdit, liveCurrency, viewedPeriod, readUnavailableBudgets,
    unavailableBudgets, budgets, canCommitProgress, recognitionDay]);
  const activeEdits = useRef(currentEditState);
  const savingBudgetEdit = useRef<BudgetEditDraft | null>(null);
  useLayoutEffect(() => {
    activeEdits.current = currentEditState;
    if (budgetDraft && !budgetEdit) {
      settleCommit(false);
      setBudgetDraft(null);
    }
    if (forecastDraft && !forecastEdit) setForecastDraft(null);
    return () => {
      activeEdits.current = { ...currentEditState, budgetEdit: null, forecastEdit: null };
    };
  }, [budgetDraft, budgetEdit, forecastDraft, forecastEdit, currentEditState, settleCommit]);
  useLayoutEffect(() => () => settleCommit(false), [settleCommit]);
  const [moveMoneyDraft, setMoveMoneyDraft] = useState<MoveMoneyState | null>(null);
  const flexSourceId = confirmedBudgetSystem === "flex" ? moveMoneyOptions.find(option => option.isFlexBucket)?.id : undefined;
  const sourceRule = confirmedBudgetSystem && `${confirmedBudgetSystem}:${flexSourceId ?? ""}`;
  const moveMoneyState = canEdit && moveMoneyDraft?.authority === authority && moveMoneyDraft.sourceRule === sourceRule &&
    moveMoneyDraft.year === selectedYear && moveMoneyDraft.month === selectedMonth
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
    if (!canEdit || !isLiveOperation(operation)) return;
    if (!sourceRule || canMoveOnSettings?.() === false) {
      toast({ title: "Money not moved", description: SETTINGS_RETRY_MESSAGE, variant: "destructive" });
      return;
    }
    const hasOptions = moveMoneyOptions.length > 0;
    if (!hasOptions || canCommitProgress?.() === false) {
      toast({
        title: "Money not moved",
        description: hasOptions ? PROGRESS_RETRY_MESSAGE : "No budgets are available to move.",
        variant: "destructive",
      });
      return;
    }
    const isOverspent = item.remaining !== null && item.remaining < 0;
    const amount = isOverspent && item.remaining !== null ? Math.abs(item.remaining).toFixed(2) : "";
    // Money leaves the budget that was clicked, unless it is overspent: then it needs the money.
    // On the flex system money always leaves the flex budget.
    const clickedId = moveMoneyOptions.find(option => option.id === item.budgetId)?.id ?? "";
    const fromBudgetId = flexSourceId ?? (isOverspent ? "" : clickedId);
    const toBudgetId = clickedId === fromBudgetId ? "" : clickedId;
    setMoveMoneyDraft({ authority, defaultApplyScope, sourceRule, fromBudgetId, toBudgetId, amount, year: selectedYear, month: selectedMonth });
  };

  const handleCommitItemBudget = (
    item: BudgetCategory,
    _group: BudgetGroup,
    value: number
  ): Promise<boolean> => {
    const restore = () => restoreItemBudget?.(item, value);
    if (!canEdit || !isLiveOperation(operation) || !Number.isFinite(value)) return Promise.resolve(false);
    if (canCommitProgress?.() === false) {
      restore();
      toast({ title: "Budget not saved", description: PROGRESS_RETRY_MESSAGE, variant: "destructive" });
      return Promise.resolve(false);
    }
    activeEdits.current.budgetEdit?.restore();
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
      restore,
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
    budgetEdit.restore();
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
      if (!budgetEdit || savingBudgetEdit.current === budgetEdit) return;
      const isCurrent = () => activeEdits.current.budgetEdit === budgetEdit && isLiveOperation(budgetEdit.authority.operation);
      const { budgetId, categoryId, categoryName, year, month } = budgetEdit.data;
      if (!isCurrent() || payload.budgetId !== budgetId || payload.categoryId !== categoryId ||
          payload.year !== year || payload.month !== month) return;

      const whenSubmitted = activeEdits.current;
      const isOriginPeriod = (period: typeof viewedPeriod) => period.year === year && period.month === month;
      const refuse = (description: string) => {
        budgetEdit.restore();
        toast({ title: "Budget not saved", description, variant: "destructive" });
      };
      if (isOriginPeriod(whenSubmitted.viewedPeriod) && whenSubmitted.canCommitProgress?.() === false) {
        refuse(PROGRESS_RETRY_MESSAGE);
        return;
      }
      if (!budgetId && (budgetEdit.viewedPeriod !== whenSubmitted.viewedPeriod || !whenSubmitted.budgets ||
          whenSubmitted.budgets.some(budget => budget.categoryId === categoryId))) {
        refuse("Review the current budget in the month you want to set and reopen the editor.");
        return;
      }

      const withheldReason = (targetId: string | undefined, includeCategory = false) => {
        const current = activeEdits.current;
        const unavailable = current.readUnavailableBudgets?.(year, month) ??
          budgetEdit.readUnavailableBudgets?.(year, month) ??
          (isOriginPeriod(current.viewedPeriod) ? current.unavailableBudgets : NO_UNAVAILABLE_BUDGETS);
        const byId = targetId ? unavailable.find(row => row.id === targetId) : undefined;
        const byCategory = !targetId || includeCategory ? unavailableBudgetFor(unavailable, { categoryId }) : undefined;
        return byId?.reason.message ?? byCategory?.reason.message ?? budgetEdit.withheldReason;
      };

      // A one-month save judges an existing budget by its own id. All future months writes twice, and the
      // check before the second write also covers the category, so apply it here before anything is saved.
      const reason = withheldReason(budgetId, payload.applyScope === "all_future");
      if (reason !== undefined) {
        refuse(reason);
        return;
      }

      // Progress may show a month-only sibling for the same category. Validate the selected parent by id.
      const targetMatches = (rows: UseBudgetModalsOptions["budgets"], targetId: string, currency: string | undefined) => {
        const target = rows?.find(row => row.id === targetId);
        return target !== undefined && target.categoryId === categoryId &&
          (target.householdId === undefined || budgetEdit.authority.householdId === undefined ||
            target.householdId === budgetEdit.authority.householdId) &&
          budgetCurrency(rows, targetId) === currency;
      };

      if (budgetId && isOriginPeriod(whenSubmitted.viewedPeriod) &&
          !targetMatches(whenSubmitted.budgets, budgetId, budgetEdit.currency)) {
        refuse(CHANGED_BUDGET_MESSAGE);
        return;
      }

      const currentCurrency = whenSubmitted.liveCurrency;
      if (!budgetId && (!currentCurrency || (budgetEdit.currency && budgetEdit.currency !== currentCurrency))) {
        refuse(currentCurrency
          ? "The household currency changed. Reopen the budget editor to enter the amount in the current currency."
          : "The household currency is unavailable. Reopen the budget editor once it is available.");
        return;
      }
      const currency = budgetId ? budgetEdit.currency : currentCurrency;
      if (!currency) {
        refuse(CURRENCY_UNKNOWN_MESSAGE.existing);
        return;
      }

      const { applyScope } = payload;
      const allFuture = applyScope === "all_future";
      const amount: MoneyDto = { amount: payload.amount, currency };
      savingBudgetEdit.current = budgetEdit;
      let phase: "first" | "forecast" | "done" = "first";
      const releaseForRetry = () => {
        phase = "done";
        if (savingBudgetEdit.current === budgetEdit) savingBudgetEdit.current = null;
      };
      const retry = () => {
        if (isCurrent()) budgetEdit.restore();
        releaseForRetry();
      };
      const finish = (saved: boolean) => {
        if (phase === "done" || !isCurrent()) return;
        releaseForRetry();
        budgetEdit.restore();
        activeEdits.current.budgetEdit = null;
        settleCommit(saved);
        setBudgetDraft(current => current === budgetEdit ? null : current);
      };
      const partialSave = (message: string) => {
        if (phase === "done" || !isCurrent()) return;
        finish(false);
        toast({
          title: "Budget partially saved",
          description: "The recurring budget was saved. The forecast needs attention. " + message +
            " Reopen the budget for the original month to review and apply it.",
          variant: "destructive",
        });
      };
      const applyForecastUpdate = (targetId: string, afterFirstWrite: boolean) => {
        if (phase !== "first" || !isCurrent()) return;
        phase = "forecast";
        updateBudgetForecast.mutate(
          {
            id: targetId,
            data: { year, month, amount, applyScope, months: allFuture ? 12 : undefined },
            ...(afterFirstWrite ? { reportPartialFailure: true } : {}),
          },
          {
            onSuccess: () => finish(true),
            onError: error => {
              if (afterFirstWrite) partialSave(userErrorMessage(error, "The forecast update could not be confirmed."));
              else retry();
            },
          }
        );
      };

      const continueAfterFirstWrite = (targetId: string, signedBudget?: Budget) => {
        if (phase !== "first" || !isCurrent()) return;
        const current = activeEdits.current;
        const originVisible = isOriginPeriod(current.viewedPeriod);
        const crossedRecognitionDay = current.recognitionDay !== whenSubmitted.recognitionDay;
        if (originVisible ? current.canCommitProgress?.() === false : crossedRecognitionDay) {
          partialSave("Progress for the original month could not be confirmed.");
          return;
        }
        const withheld = withheldReason(targetId, true);
        if (withheld !== undefined) {
          partialSave(withheld);
          return;
        }

        const signedCurrency = signedBudget && budgetCurrency([signedBudget], targetId);
        const signedTargetChanged = signedBudget && (
          signedBudget.id !== targetId ||
          (signedBudget.categoryId !== undefined && signedBudget.categoryId !== categoryId) ||
          (signedBudget.householdId !== undefined && signedBudget.householdId !== budgetEdit.authority.householdId &&
            budgetEdit.authority.householdId !== undefined) ||
          (signedCurrency !== undefined && signedCurrency !== currency)
        );
        // Same-day creation can finish from its signed response before progress
        // reflects the new parent. After rollover even that parent needs a live match.
        const liveBudgets = originVisible ? current.budgets : undefined;
        const needsLiveMatch = originVisible && (crossedRecognitionDay || !!budgetId ||
          liveBudgets?.some(row => row.id === targetId || row.categoryId === categoryId));
        const competingCreate = !budgetId && liveBudgets?.some(row => row.id !== targetId && row.categoryId === categoryId);
        if (!targetId || signedTargetChanged || competingCreate ||
            (needsLiveMatch && !targetMatches(liveBudgets, targetId, currency))) {
          partialSave("The category budget or its currency has changed.");
          return;
        }
        applyForecastUpdate(targetId, true);
      };

      if (!budgetId) {
        // "This month only": create that period's limit without a recurring default.
        createBudget.mutate(
          {
            name: categoryName,
            categoryId,
            amount,
            period: "monthly",
            ...(allFuture ? { deferSuccess: true } : { onlyFor: { year, month } }),
          },
          {
            onSuccess: created => {
              if (allFuture) continueAfterFirstWrite(created.id, created);
              else finish(true);
            },
            onError: retry,
          }
        );
      } else if (allFuture) {
        updateBudget.mutate(
          { id: budgetId, data: { amount }, deferSuccess: true },
          { onSuccess: updated => continueAfterFirstWrite(budgetId, updated), onError: retry }
        );
      } else {
        applyForecastUpdate(budgetId, false);
      }
    },
    [budgetEdit, createBudget, updateBudget, updateBudgetForecast, settleCommit, toast]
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
      if (!moveMoneyState || activeMove.current !== moveMoneyState || !isLiveOperation(moveMoneyState.authority.operation)) return;
      if (canMoveOnSettings?.() === false) {
        toast({ title: "Money not moved", description: SETTINGS_RETRY_MESSAGE, variant: "destructive" });
        return;
      }
      const targetsAvailable = [payload.fromBudgetId, payload.toBudgetId]
        .every(id => moveMoneyOptions.some(option => option.id === id));
      if (canCommitProgress?.() === false || !targetsAvailable) {
        toast({
          title: "Money not moved",
          description: targetsAvailable ? PROGRESS_RETRY_MESSAGE : "The selected budgets changed. Choose available budgets and try again.",
          variant: "destructive",
        });
        return;
      }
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
    [moveBudgetAmount, moveMoneyState, writeCurrency, canCommitProgress, canMoveOnSettings, moveMoneyOptions, toast]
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
