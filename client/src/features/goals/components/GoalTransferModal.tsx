import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { format } from "date-fns";
import { calendarDateAsLocalDate, useHouseholdDateDefault } from "@/lib/calendarZone";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  useGoals,
  useTransferBetweenGoals,
  type Goal,
} from "@/hooks/useGoals";
import { useAccounts } from "@/hooks/useAccounts";
import { useCategories } from "@/hooks/useCategories";
import { GoalTransferForm } from "./GoalTransferForm";
import { OverfundConfirm, needsOverfundConfirm } from "./OverfundConfirm";
import { isOverfundRefusal } from "../hooks/useContributeFromAccount";
import { useContributionAttempt } from "../hooks/useContributionAttempt";
import { generateIdempotencyKey } from "@/lib/api";
import { checkTransferAmount } from "./transferAmount";
import { contributionBudgetCategory } from "./contributionBudgetCategory";
import { canPayContribution, contributionRequestFor } from "./contributionRequest";

/** The rows, plus the one an unanswered send still names when a refetch has dropped it. */
function withSent<T extends { id: string }>(rows: T[], sent: T | undefined): T[] {
  return sent && !rows.some((row) => row.id === sent.id) ? [...rows, sent] : rows;
}

export function GoalTransferModal({
  open,
  onClose,
  sourceGoal,
  refreshNotice,
}: {
  open: boolean;
  onClose: () => void;
  sourceGoal?: Goal | null;
  refreshNotice?: ReactNode;
}) {
  const { data: goals = [] } = useGoals({ includeArchived: false });
  const { data: accounts = [] } = useAccounts();
  const { data: categoriesData } = useCategories({ includeArchived: false });
  const transferMutation = useTransferBetweenGoals();

  const [mode, setMode] = useState<"goal-to-goal" | "account-to-goal">(
    "goal-to-goal"
  );

  // Form State
  const [fromId, setFromId] = useState(""); // Goal ID or Account ID
  // The currency the account had when it was chosen: a typed amount is never read in another one.
  const [fromCurrency, setFromCurrency] = useState<string>();
  const [toGoalId, setToGoalId] = useState("");
  const [amount, setAmount] = useState("");
  // NEW-15: the server's day, UTC for a legacy household; reset each time the dialog opens.
  const dateDefault = useHouseholdDateDefault();
  const date = useMemo(() => calendarDateAsLocalDate(dateDefault.date), [dateDefault.date]);
  const [isBudget, setIsBudget] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmOverfund, setConfirmOverfund] = useState(false);
  // One key per contribution as entered: resending it unchanged replays, so a
  // double submit records one expense; any edit makes it a new contribution.
  const contributionKey = useMemo(
    () => generateIdempotencyKey(),
    [open, mode, fromId, toGoalId, amount, dateDefault.date, reason, isBudget]
  );
  // The draft the server refused with its over-fund 409: nothing was written, and a confirmation
  // lets the same transfer go through (#245, Astra round 2). A contribution keeps its own.
  const [refusedTransfer, setRefusedTransfer] = useState<string>();
  const contribution = useContributionAttempt(toGoalId, contributionKey);
  const { retry } = contribution;
  const payingAccounts = useMemo(() => accounts.filter(canPayContribution), [accounts]);
  const fromAccount = retry?.account ??
    payingAccounts.find((account) => account.id === fromId && account.currency === fromCurrency);
  const isAccountRetired = mode === "account-to-goal" && fromId !== "" && !fromAccount;
  useEffect(() => {
    if (isAccountRetired) setFromId("");
  }, [isAccountRetired]);

  // Only a closed-to-open change resets the date: a refetch must not move a picked date (and so the key).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) dateDefault.reset();
    wasOpen.current = open;
  }, [open, dateDefault.reset]);

  useEffect(() => {
    if (!open) {
      setFromId("");
      setToGoalId("");
      setAmount("");
      setReason("");
      setIsBudget(false);
      setConfirmOverfund(false);
      setMode("goal-to-goal");
      return;
    }

    if (sourceGoal) {
      setFromId(sourceGoal.id);
      setMode("goal-to-goal");
    }
  }, [open, sourceGoal?.id]); // the id, not the object: a refetch of the same goal changes nothing

  const fromGoal = useMemo(
    () =>
      mode === "goal-to-goal" ? goals.find((goal) => goal.id === fromId) : null,
    [goals, fromId, mode]
  );

  const availableTargets = useMemo(() => {
    if (mode === "account-to-goal") return goals;
    if (!fromGoal) return goals;
    return goals.filter(
      (goal) =>
        goal.id !== fromGoal.id &&
        goal.type === fromGoal.type &&
        goal.currency === fromGoal.currency &&
        !goal.isArchived
    );
  }, [goals, fromGoal, mode]);

  const resolvedCategory = useMemo(() => contributionBudgetCategory(categoriesData), [categoriesData]);
  const budgetCategory = retry ? retry.budgetCategory : resolvedCategory;

  const targetGoal = retry?.goal ?? goals.find((goal) => goal.id === toGoalId);
  // A target the source cannot pay (another currency, or the source itself) is dropped, not left to send.
  const isTargetAvailable = retry !== null || availableTargets.some((goal) => goal.id === toGoalId);
  useEffect(() => {
    if (toGoalId && !isTargetAvailable) setToGoalId("");
  }, [toGoalId, isTargetAvailable]);
  // A goal is never an account: each tab starts with its own source. Opened from a goal, that goal
  // pays the others, or is the one an account pays into.
  const changeMode = (next: typeof mode) => {
    setMode(next);
    setFromId(next === "goal-to-goal" ? sourceGoal?.id ?? "" : "");
    if (sourceGoal) setToGoalId(next === "goal-to-goal" ? "" : sourceGoal.id);
  };
  // A yes is for one draft: another goal or amount asks again. A resend keeps its key, and its yes.
  useEffect(() => setConfirmOverfund(false), [contributionKey]);
  // Both modes move money into the target, so both follow the over-fund rule (goals QA F5).
  // The amount is only comparable with the goal's balance in the goal's own currency;
  // across currencies the server's 409 is what asks.
  const comparable = mode === "goal-to-goal" || fromAccount?.currency === targetGoal?.currency;
  // A retry asks only what its first send did, or what the server has asked since.
  const hintsOverfund = (targetGoal?.progressAvailability === "unavailable" || comparable) && needsOverfundConfirm(targetGoal, amount);
  const asksOverfund = retry ? retry.asksOverfund : refusedTransfer === contributionKey || hintsOverfund;
  const overfundConfirmed = asksOverfund && confirmOverfund ? true : undefined;

  // Sent exactly as typed: a JS number would round 2.675 to 2.67 (#245, Astra round 3).
  const amountCheck = checkTransferAmount(amount);
  const exactAmount = amountCheck.amount;
  const sourceCurrency = mode === "goal-to-goal" ? fromGoal?.currency : fromAccount?.currency;
  const canSubmit =
    sourceCurrency &&
    isTargetAvailable &&
    exactAmount &&
    (!asksOverfund || confirmOverfund) &&
    (mode === "goal-to-goal" || !isBudget || !!budgetCategory);

  const handleSubmit = async () => {
    if (!canSubmit || !exactAmount || !sourceCurrency || !targetGoal) return;

    if (mode === "goal-to-goal") {
      try {
        await transferMutation.mutateAsync({
          fromGoalId: fromId,
          toGoalId,
          amount: { amount: exactAmount, currency: sourceCurrency },
          reason: reason || undefined,
          confirmOverfund: overfundConfirmed,
        });
      } catch (error) {
        // The transfer's hook shows its own error.
        if (isOverfundRefusal(error) && contribution.isCurrentDraft(contributionKey)) {
          setRefusedTransfer(contributionKey);
          setConfirmOverfund(false);
        }
        return;
      }
    } else if (fromAccount) {
      // The expense and its link are one server write (#245, Astra round 2). A retry
      // under the same key resends the first request; only the confirmation is fresh.
      dateDefault.hold(); // sent with this key: a late zone must not move it
      const attempt = retry ?? { goal: targetGoal, account: fromAccount, budgetCategory, asksOverfund, ...contributionRequestFor(null, contributionKey, () => ({
        accountId: fromId,
        amount: { amount: exactAmount, currency: sourceCurrency },
        date: dateDefault.date,
        reason: reason || undefined,
        categoryId: isBudget ? budgetCategory?.id : undefined,
        idempotencyKey: contributionKey,
      })) };
      const outcome = await contribution.send(attempt, overfundConfirmed);
      if (outcome === "asksOverfund" && contribution.isCurrentDraft(contributionKey)) setConfirmOverfund(false);
      if (outcome !== "recorded") return;
    }
    // Cancelled and reopened, or edited, while this was on its way: the newer draft stays.
    if (contribution.isCurrentDraft(contributionKey)) onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(value) => (!value ? onClose() : null)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Transfer / Contribute</DialogTitle>
        </DialogHeader>

        {refreshNotice}

        <GoalTransferForm
          mode={mode}
          onModeChange={changeMode}
          goals={goals}
          accounts={withSent(payingAccounts, retry?.account)}
          availableTargets={withSent(availableTargets, retry?.goal)}
          fromId={fromId}
          onFromChange={(id) => {
            setFromId(id);
            setFromCurrency(accounts.find((account) => account.id === id)?.currency);
          }}
          toGoalId={toGoalId}
          onToGoalChange={setToGoalId}
          amount={amount}
          amountError={amountCheck.error}
          onAmountChange={setAmount}
          date={date}
          // The picker's Date is a local calendar day; UTC would shift it east of Greenwich.
          onDateChange={(picked) => dateDefault.choose(format(picked, "yyyy-MM-dd"))}
          reason={reason}
          onReasonChange={setReason}
          isBudget={isBudget}
          onBudgetChange={setIsBudget}
          budgetCategory={budgetCategory}
        />

        {asksOverfund && targetGoal ? (
          <OverfundConfirm goal={targetGoal} checked={confirmOverfund} onCheckedChange={setConfirmOverfund} />
        ) : null}

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={
              !canSubmit ||
              transferMutation.isPending ||
              contribution.isPending
            }
          >
            {transferMutation.isPending || contribution.isPending
              ? "Transferring..."
              : "Transfer"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
