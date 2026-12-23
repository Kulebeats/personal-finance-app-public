/**
 * GoalCreationWizard Component
 *
 * Modal wizard for creating goals (save_up, pay_down, investment).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccounts } from "@/hooks/useAccounts";
import {
  type GoalType,
  useAssignAccountForGoal,
  useCreateGoal,
  useAvailableFunds,
} from "@/hooks/useGoals";
import { useFormatters } from "@/contexts/SettingsContext";
import type { ApiError } from "@/lib/api";
import { householdCalendarToday, useCalendarYearMonth, useHouseholdCalendarToday } from "@/lib/calendarZone";
import { SaveUpGoalForm, type SaveUpGoalDraft } from "./SaveUpGoalForm";
import { PayDownGoalForm, type PayDownGoalDraft } from "./PayDownGoalForm";
import {
  InvestmentGoalForm,
  type InvestmentGoalDraft,
} from "./InvestmentGoalForm";
import {
  GoalAssignmentStep,
  type AssignmentDraft,
} from "./GoalAssignmentStep";
import {
  DEFAULT_SAVE_UP,
  DEFAULT_PAY_DOWN,
  DEFAULT_INVESTMENT,
  parseAmount,
  getMonthsRemaining,
  buildSaveUpPayload,
  buildInvestmentPayload,
  buildPayDownPayload,
  buildAssignmentPayload,
  calculateTotalAssigned,
} from "./GoalCreationWizardData";
import { GoalValidationSummary } from "./GoalValidationSummary";
import { saveUpRequiredErrors, payDownRequiredErrors, investmentRequiredErrors } from "./goalRequiredFields";

type GoalDates = Pick<SaveUpGoalDraft, "startDate" | "targetDate">;

export function GoalCreationWizard({
  open,
  onClose,
  initialType,
}: {
  open: boolean;
  onClose: () => void;
  initialType?: GoalType;
}) {
  const createGoal = useCreateGoal();
  const assignAccount = useAssignAccountForGoal();
  const { formatCurrency, currency: defaultCurrency } = useFormatters();
  const currentMonth = useCalendarYearMonth();
  const today = useHouseholdCalendarToday();
  const { data: accounts = [], isLoading: accountsLoading } = useAccounts({
    includeArchived: false,
    includeHidden: false,
  });
  const { data: availableFunds = [] } = useAvailableFunds();

  const [goalType, setGoalType] = useState<GoalType>(initialType ?? "save_up");
  const [validationAttempt, setValidationAttempt] = useState(0);
  const [dateRefusal, setDateRefusal] = useState<string | null>(null);
  const dateSubmission = useRef<symbol | null>(null);
  useEffect(() => {
    dateSubmission.current = null;
    setValidationAttempt(0);
    setDateRefusal(null);
  }, [open]);
  const [saveUpDraft, setSaveUpDraft] =
    useState<SaveUpGoalDraft>(DEFAULT_SAVE_UP);
  const [payDownDraft, setPayDownDraft] =
    useState<PayDownGoalDraft>(DEFAULT_PAY_DOWN);
  const [investmentDraft, setInvestmentDraft] =
    useState<InvestmentGoalDraft>(DEFAULT_INVESTMENT);
  const [saveUpStep, setSaveUpStep] = useState<"details" | "assignments">(
    "details"
  );
  const [assignments, setAssignments] = useState<
    Record<string, AssignmentDraft>
  >({});

  const investmentAccounts = useMemo(
    () => accounts.filter((account) => account.type === "investment"),
    [accounts]
  );

  const debtAccounts = useMemo(
    () =>
      accounts.filter((account) => ["credit", "loan"].includes(account.type)),
    [accounts]
  );

  useEffect(() => {
    if (!open) {
      setGoalType(initialType ?? "save_up");
      setSaveUpDraft(DEFAULT_SAVE_UP);
      setPayDownDraft(DEFAULT_PAY_DOWN);
      setInvestmentDraft(DEFAULT_INVESTMENT);
      setSaveUpStep("details");
      setAssignments({});
    }
  }, [open, initialType]);

  const assignmentList = useMemo(
    () =>
      Object.values(assignments).filter(
        (assignment) => assignment.assignmentType !== "none"
      ),
    [assignments]
  );

  const totalAssigned = useMemo(
    () => calculateTotalAssigned(assignmentList, accounts),
    [assignmentList, accounts]
  );

  const targetAmount = parseAmount(saveUpDraft.targetAmount);
  const monthsRemaining = saveUpDraft.targetDate > today
    ? getMonthsRemaining(saveUpDraft.targetDate, currentMonth)
    : null;
  const remainingAmount = Math.max(0, targetAmount - totalAssigned);
  const monthlyNeeded =
    monthsRemaining && remainingAmount > 0
      ? remainingAmount / monthsRemaining
      : null;

  const updateAssignment = (
    accountId: string,
    next: Partial<AssignmentDraft>
  ) => {
    setAssignments((prev) => {
      const current = prev[accountId] ?? {
        accountId,
        assignmentType: "none",
        partialAmount: "",
      };
      const updated = { ...current, ...next };
      if (updated.assignmentType === "none") {
        const clone = { ...prev };
        delete clone[accountId];
        return clone;
      }
      return { ...prev, [accountId]: updated };
    });
  };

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

  const clearFeedbackForDateChange = (previous: GoalDates, next: GoalDates) => {
    if (previous.startDate !== next.startDate || previous.targetDate !== next.targetDate) {
      clearDateFeedback();
    }
  };

  const handleSaveUpChange = (next: SaveUpGoalDraft) => {
    clearFeedbackForDateChange(saveUpDraft, next);
    setSaveUpDraft(next);
  };

  const handleInvestmentChange = (next: InvestmentGoalDraft) => {
    clearFeedbackForDateChange(investmentDraft, next);
    setInvestmentDraft(next);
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
      if (goalType === "save_up") setSaveUpStep("details");
      setValidationAttempt(value => value + 1);
    };
  };

  const handleSubmit = async () => {
    // The same wizard can stay open across midnight without re-rendering.
    const submitErrors = getFieldErrors(householdCalendarToday());
    if (Object.keys(submitErrors).length) {
      if (goalType === "save_up") setSaveUpStep("details");
      setValidationAttempt(value => value + 1);
      return;
    }
    clearDateFeedback();
    const currency = defaultCurrency || "ZMW";

    if (goalType === "save_up") {
      if (saveUpStep === "details") {
        setSaveUpStep("assignments");
        return;
      }

      const payload = buildSaveUpPayload(saveUpDraft, currency);
      const showDateRefusal = captureDateRefusal();

      try {
        const created = await createGoal.mutateAsync(payload);
        for (const assignment of assignmentList) {
          try {
            await assignAccount.mutateAsync({
              goalId: created.id,
              data: buildAssignmentPayload(assignment, currency),
            });
          } catch {
            // Toast handled by hook; continue assigning remaining accounts.
          }
        }
        onClose();
      } catch (error) {
        showDateRefusal(error);
      }
      return;
    }

    if (goalType === "investment") {
      const payload = buildInvestmentPayload(investmentDraft, currency);
      createGoal.mutate(payload, {
        onSuccess: () => onClose(),
        onError: captureDateRefusal(),
      });
      return;
    }

    const payload = buildPayDownPayload(payDownDraft, accounts, currency);
    createGoal.mutate(payload, {
      onSuccess: () => onClose(),
    });
  };

  const errors = getFieldErrors(today);
  if (dateField && dateRefusal && !errors[dateField]) {
    errors[dateField] = dateRefusal;
  }
  const visibleErrors = validationAttempt ? errors : {};

  return (
    <Dialog open={open} onOpenChange={(value) => (!value ? onClose() : null)}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Create a goal</DialogTitle>
          <DialogDescription>Choose a goal type and enter its details. Save Up goals can then be linked to accounts.</DialogDescription>
        </DialogHeader>
        <GoalValidationSummary errors={errors} attempt={validationAttempt} />

        <Tabs
          value={goalType}
          onValueChange={(val) => {
            clearDateFeedback();
            setGoalType(val as GoalType);
            setValidationAttempt(0);
          }}
        >
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="save_up">Save Up</TabsTrigger>
            <TabsTrigger value="pay_down">Pay Down</TabsTrigger>
            <TabsTrigger value="investment">Investment</TabsTrigger>
          </TabsList>
          <TabsContent value="save_up" className="mt-4">
            {saveUpStep === "details" ? (
              <SaveUpGoalForm value={saveUpDraft} onChange={handleSaveUpChange} errors={visibleErrors} />
            ) : (
              <GoalAssignmentStep
                accounts={accounts}
                assignments={assignments}
                onAssignmentChange={updateAssignment}
                availableFunds={availableFunds}
                totalAssigned={totalAssigned}
                remainingAmount={remainingAmount}
                monthsRemaining={monthsRemaining}
                monthlyNeeded={monthlyNeeded}
                spendingReducesProgress={saveUpDraft.spendingReducesProgress}
                formatCurrency={formatCurrency}
              />
            )}
          </TabsContent>
          <TabsContent value="pay_down" className="mt-4">
            <PayDownGoalForm
              value={payDownDraft}
              onChange={setPayDownDraft}
              accounts={debtAccounts}
              accountsLoading={accountsLoading}
              errors={visibleErrors}
            />
          </TabsContent>
          <TabsContent value="investment" className="mt-4">
            <InvestmentGoalForm
              value={investmentDraft}
              onChange={handleInvestmentChange}
              accounts={investmentAccounts}
              errors={visibleErrors}
            />
          </TabsContent>
        </Tabs>

        <DialogFooter>
          {goalType === "save_up" && saveUpStep === "assignments" ? (
            <Button
              variant="ghost"
              onClick={() => setSaveUpStep("details")}
              disabled={createGoal.isPending}
            >
              Back
            </Button>
          ) : null}
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={createGoal.isPending}
          >
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={createGoal.isPending}
          >
            {createGoal.isPending
              ? "Creating..."
              : goalType === "save_up" && saveUpStep === "details"
                ? "Continue"
                : "Create goal"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
