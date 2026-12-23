import { useEffect, useRef, useState } from "react";
import type { GoalType } from "@/hooks/useGoals";
import type { ApiError } from "@/lib/api";
import { householdCalendarToday, useCalendarYearMonth, useHouseholdCalendarToday } from "@/lib/calendarZone";
import type { InvestmentGoalDraft } from "./InvestmentGoalForm";
import type { PayDownGoalDraft } from "./PayDownGoalForm";
import type { SaveUpGoalDraft } from "./SaveUpGoalForm";
import { getMonthsRemaining } from "./GoalCreationWizardData";
import { investmentRequiredErrors, payDownRequiredErrors, saveUpRequiredErrors } from "./goalRequiredFields";

type GoalDates = Pick<SaveUpGoalDraft, "startDate" | "targetDate">;

export function useGoalCreationValidation({
  open,
  goalType,
  saveUpDraft,
  payDownDraft,
  investmentDraft,
  onInvalid,
}: {
  open: boolean;
  goalType: GoalType;
  saveUpDraft: SaveUpGoalDraft;
  payDownDraft: PayDownGoalDraft;
  investmentDraft: InvestmentGoalDraft;
  onInvalid: () => void;
}) {
  const currentMonth = useCalendarYearMonth();
  const today = useHouseholdCalendarToday();
  const [validationAttempt, setValidationAttempt] = useState(0);
  const [dateRefusal, setDateRefusal] = useState<string | null>(null);
  const dateSubmission = useRef<symbol | null>(null);

  useEffect(() => {
    dateSubmission.current = null;
    setValidationAttempt(0);
    setDateRefusal(null);
  }, [open]);

  const dateField = goalType === "save_up" ? "save-up-target-date" : goalType === "investment" ? "inv-target-date" : null;
  const targetDate = goalType === "save_up" ? saveUpDraft.targetDate : investmentDraft.targetDate;

  const getFieldErrors = (day: string) => {
    if (goalType === "pay_down") return payDownRequiredErrors(payDownDraft);
    const errors = goalType === "save_up" ? saveUpRequiredErrors(saveUpDraft) : investmentRequiredErrors(investmentDraft);
    if (dateField && targetDate && targetDate <= day) {
      errors[dateField] = "Choose a date after today in the household calendar.";
    }
    return errors;
  };

  const clearDateFeedback = () => {
    dateSubmission.current = null;
    setDateRefusal(null);
  };

  const resetValidation = () => {
    clearDateFeedback();
    setValidationAttempt(0);
  };

  const changeDatedDraft = <Draft extends GoalDates>(
    previous: Draft,
    next: Draft,
    apply: (draft: Draft) => void,
  ) => {
    if (previous.startDate !== next.startDate || previous.targetDate !== next.targetDate) {
      clearDateFeedback();
    }
    apply(next);
  };

  const announceErrors = () => {
    onInvalid();
    setValidationAttempt(value => value + 1);
  };

  const captureDateRefusal = () => {
    const submission = Symbol();
    dateSubmission.current = submission;
    return (error: unknown) => {
      if (dateSubmission.current !== submission) return;
      const fields = (error as ApiError | null)?.fields;
      if (!Array.isArray(fields)) return;
      const refusal = fields.find(field => field?.field === "targetDate" && typeof field.message === "string");
      if (!refusal) return;
      setDateRefusal(refusal.message);
      announceErrors();
    };
  };

  const validateForSubmit = () => {
    // The same wizard can stay open across midnight without re-rendering.
    const submitErrors = getFieldErrors(householdCalendarToday());
    if (Object.keys(submitErrors).length) {
      announceErrors();
      return false;
    }
    clearDateFeedback();
    return true;
  };

  const errors = getFieldErrors(today);
  if (dateField && dateRefusal && !errors[dateField]) {
    errors[dateField] = dateRefusal;
  }

  const saveUpMonthsRemaining = saveUpDraft.targetDate > today
    ? getMonthsRemaining(saveUpDraft.targetDate, currentMonth)
    : null;

  return {
    saveUpMonthsRemaining,
    errors,
    validationAttempt,
    visibleErrors: validationAttempt ? errors : {},
    resetValidation,
    changeDatedDraft,
    captureDateRefusal,
    validateForSubmit,
  };
}
