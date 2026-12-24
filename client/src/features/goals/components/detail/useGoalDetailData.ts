import { useMemo } from "react";
import { useAccounts } from "@/hooks/useAccounts";
import { transactionKeys, useTransactions } from "@/hooks/useTransactions";
import {
  goalKeys,
  useGoal,
  useGoals,
  useGoalContributions,
  useGoalAssignments,
  useGoalTransfersForGoal,
  useGoalActivity,
  useGoalTransactions,
  useAssignAccount,
  usePayoffScenarios,
  useCalculatePayoff,
  useUnlinkTransaction,
  useDebtStrategy,
  type PayoffScenario,
} from "@/hooks/useGoals";
import { parseMoney } from "@/lib/utils";
import { isGoalProgressHidden } from "../GoalProgressHidden";
import type { ScenarioKey } from "../GoalDetailTypes";
import { useGoalDetailRead } from "./useGoalDetailRead";

const activityOptions = { limit: 20 };

function parseAmount(value?: string | number | null) {
  return parseMoney(value);
}

export interface UseGoalDetailDataProps {
  goalId: string;
  open: boolean;
}

export function useGoalDetailData({ goalId, open }: UseGoalDetailDataProps) {
  // Core goal data
  const {
    data: cachedGoal, isError, isFetching, isAccessDenied, needsPostWriteRefresh, refetch: refetchGoal,
  } = useGoal(open ? goalId : "");
  // Invalidation after a write supersedes the old overview. An already-open
  // draft can stay mounted until access is refused or its goal changes.
  const draftGoal = isAccessDenied ? undefined : cachedGoal;
  const goal = needsPostWriteRefresh ? undefined : draftGoal;
  const readGoalId = open ? goalId : "";
  const assignmentQuery = useGoalAssignments(readGoalId);
  const transferQuery = useGoalTransfersForGoal(readGoalId);
  const activityQuery = useGoalActivity(readGoalId, activityOptions);
  const contributionQuery = useGoalContributions(readGoalId);
  const linkedTransactionsQuery = useGoalTransactions(readGoalId);

  // Pay Down Data
  const { data: payDownGoals = [] } = useGoals({
    type: "pay_down",
    includeArchived: false,
    includeCompleted: true,
  });

  const { data: accounts = [] } = useAccounts({
    includeArchived: false,
    includeHidden: false,
  });

  // Payment transactions for debt goals
  const debtAccountId =
    goal?.type === "pay_down" ? goal.debtAccountId ?? "" : "";
  const paymentFilters = debtAccountId ? { accountId: debtAccountId, limit: 50, type: "transfer" as const } : undefined;
  const paymentQuery = useTransactions(paymentFilters, { enabled: !!debtAccountId && open });
  const dependentReads = {
    assignments: useGoalDetailRead(goalKeys.assignments(readGoalId), assignmentQuery, assignmentQuery.data),
    transfers: useGoalDetailRead(goalKeys.transfersForGoal(readGoalId), transferQuery, transferQuery.data),
    activity: useGoalDetailRead(goalKeys.activity(readGoalId, activityOptions), activityQuery, activityQuery.data),
    payments: useGoalDetailRead(
      paymentFilters ? transactionKeys.list(paymentFilters) : undefined, paymentQuery, paymentQuery.data?.transactions,
    ),
    contributions: useGoalDetailRead(goalKeys.contributions(readGoalId), contributionQuery, contributionQuery.data),
    linkedTransactions: useGoalDetailRead(goalKeys.transactions(readGoalId), linkedTransactionsQuery, linkedTransactionsQuery.data),
  };
  const assignmentsVerified = dependentReads.assignments.status === "ready";
  const linkedTransactionsVerified = dependentReads.linkedTransactions.status === "ready";
  const assignments = dependentReads.assignments.canShowRows ? assignmentQuery.data ?? [] : [];

  // Mutations
  const assignAccount = useAssignAccount(goalId);
  const unlinkTransaction = useUnlinkTransaction(goalId);

  // Scenarios
  const isPayDownGoal = goal?.type === "pay_down";
  const payoffScenarios = usePayoffScenarios(
    open && isPayDownGoal ? goalId : ""
  );
  const calculatePayoff = useCalculatePayoff(goalId);
  const debtStrategy = useDebtStrategy();

  // Derived values
  const goalCurrency = goal?.currency ?? "ZMW";
  const usesHoldings =
    goal?.type === "investment" && goal.progressSource === "holdings";
  const usesContributionSource =
    goal?.type === "investment" && goal.progressSource === "contributions";

  const filteredAccounts = useMemo(
    () => accounts.filter((account) => account.currency === goalCurrency),
    [accounts, goalCurrency]
  );

  const payDownGoalMap = useMemo(() => {
    const map = new Map<string, (typeof payDownGoals)[number]>();
    payDownGoals.forEach((item) => map.set(item.id, item));
    return map;
  }, [payDownGoals]);

  // Amount calculations
  const targetAmount = goal ? parseAmount(goal.targetAmount) : 0;
  const currentAmount = goal ? parseAmount(goal.currentAmount) : 0;
  const progressAmount = goal
    ? goal.type === "pay_down"
      ? Math.max(0, targetAmount - currentAmount)
      : Math.min(targetAmount, currentAmount)
    : 0;

  const remainingAmount = goal
    ? goal.type === "pay_down"
      ? Math.max(0, currentAmount)
      : Math.max(0, targetAmount - currentAmount)
    : 0;

  const percentComplete =
    targetAmount > 0 ? Math.round((progressAmount / targetAmount) * 100) : 0;

  const hasAutoSyncAssignments = assignmentsVerified && assignments.some(
    (assignment) =>
      assignment.assignmentType === "full_balance" && assignment.autoUpdate
  );

  // Debt strategy inputs
  const debtInputs = useMemo(
    () =>
      payDownGoals
        // A withheld balance would enter the strategy as zero.
        .filter((item) => item.interestRate && item.minimumPayment && !isGoalProgressHidden(item))
        .map((item) => ({
          id: item.id,
          balance: Math.abs(parseAmount(item.currentAmount)),
          rate: parseAmount(item.interestRate),
          minPayment: parseAmount(item.minimumPayment),
        }))
        .filter((item) => item.balance > 0 && item.minPayment >= 0),
    [payDownGoals]
  );

  const canRunStrategies = debtInputs.length >= 2;

  // Scenario keys
  const availableScenarioKeys = useMemo<ScenarioKey[]>(() => {
    const keys: ScenarioKey[] = [
      "minimum",
      "current",
      "accelerated",
      "aggressive",
    ];
    if (payoffScenarios.data?.custom || calculatePayoff.data) {
      keys.push("custom");
    }
    return keys;
  }, [payoffScenarios.data, calculatePayoff.data]);

  const scenarioLabels: Record<ScenarioKey, string> = {
    minimum: "Minimum",
    current: "Current",
    accelerated: "Accelerated",
    aggressive: "Aggressive",
    custom: "Custom",
  };

  const scenarioDescriptions: Record<ScenarioKey, string> = {
    minimum: "Minimum payment only",
    current: "Your current monthly payment",
    accelerated: "1.5x minimum payment",
    aggressive: "2x minimum payment",
    custom: "Custom payment scenario",
  };

  // Permission flags
  const contributionEnabled =
    goal?.type === "save_up" || usesContributionSource;
  const canContribute = contributionEnabled && assignmentsVerified && !hasAutoSyncAssignments;
  const canLinkTransactions = canContribute && linkedTransactionsVerified;

  const disableFullBalanceAssignment =
    goal?.type === "save_up" && !!goal.spendingReducesProgress;

  const linkDisabledReason =
    goal?.type === "investment" && !usesContributionSource
      ? "Linking is only available for investment goals tracked by contributions."
      : goal?.type !== "save_up" && !usesContributionSource
      ? "Linking is only available for Save Up goals."
      : hasAutoSyncAssignments
      ? "Linking is disabled for goals with auto-synced accounts."
      : null;

  const transferDisabled = !!(
    goal?.isCompleted || goal?.status === "completed" || goal?.isArchived
  );
  const transferDisabledReason = transferDisabled
    ? "Transfers are disabled for completed or archived goals."
    : null;

  // Use only a verified link history to exclude candidates in the link dialog.
  const verifiedGoalTransactions = linkedTransactionsVerified ? linkedTransactionsQuery.data : undefined;
  const linkedTransactionIds = useMemo(
    () => new Set(verifiedGoalTransactions?.map((item) => item.transactionId)),
    [verifiedGoalTransactions]
  );

  const canShowPayments = dependentReads.payments.canShowRows;
  const paymentTransactions = useMemo(() => {
    const list = canShowPayments ? paymentQuery.data?.transactions ?? [] : [];
    return list
      .filter((transaction) => transaction.isTransferIn)
      .map((transaction) => ({
        id: transaction.id,
        name: transaction.name,
        date: transaction.date,
        amount: transaction.amount,
      }));
  }, [paymentQuery.data, canShowPayments]);

  return {
    dependentReads,

    // Core data
    isError,
    isFetching,
    isAccessDenied,
    refetchGoal,
    goal,
    draftGoal,
    assignments,
    transfers: dependentReads.transfers.canShowRows ? transferQuery.data ?? [] : [],
    activity: dependentReads.activity.canShowRows ? activityQuery.data ?? [] : [],
    contributions: dependentReads.contributions.canShowRows ? contributionQuery.data ?? [] : [],
    goalTransactions: dependentReads.linkedTransactions.canShowRows ? linkedTransactionsQuery.data ?? [] : [],

    // Accounts
    accounts,
    filteredAccounts,

    // Pay down specific
    payDownGoals,
    payDownGoalMap,
    debtAccountId,
    paymentTransactions,
    debtInputs,
    canRunStrategies,
    isPayDownGoal,

    // Amount calculations
    targetAmount,
    currentAmount,
    progressAmount,
    remainingAmount,
    percentComplete,
    goalCurrency,

    // Goal type flags
    usesHoldings,
    usesContributionSource,
    hasAutoSyncAssignments,

    // Permission flags
    contributionEnabled,
    canContribute,
    canLinkTransactions,
    disableFullBalanceAssignment,
    linkDisabledReason,
    transferDisabled,
    transferDisabledReason,

    // Transaction linking
    linkedTransactionIds,

    // Scenarios
    payoffScenarios,
    calculatePayoff,
    availableScenarioKeys,
    scenarioLabels,
    scenarioDescriptions,

    // Mutations
    assignAccount,
    unlinkTransaction,
    debtStrategy,
  };
}

export type GoalDetailData = ReturnType<typeof useGoalDetailData>;

export function getScenarioData(
  scenarioKey: ScenarioKey,
  payoffScenarios: ReturnType<typeof usePayoffScenarios>,
  calculatePayoff: ReturnType<typeof useCalculatePayoff>
): PayoffScenario | null {
  if (scenarioKey === "custom") {
    return calculatePayoff.data ?? payoffScenarios.data?.custom ?? null;
  }
  return payoffScenarios.data
    ? payoffScenarios.data[scenarioKey] ?? null
    : null;
}
