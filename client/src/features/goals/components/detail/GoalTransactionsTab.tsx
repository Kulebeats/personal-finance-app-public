import type { Dispatch, SetStateAction } from "react";

import { Button } from "@/components/ui/button";
import type { MoneyDto } from "@/lib/api";
import { ContributionHistoryList } from "../ContributionHistoryList";
import { isGoalProgressHidden } from "../GoalProgressHidden";
import type { Goal } from "../../types";
import {
  PaymentHistoryList,
  TransactionsList,
} from "../GoalHistoryList";
import type { GoalDetailData } from "./useGoalDetailData";
import { GoalDependentRead, type GoalDependentReadState } from "./GoalDependentRead";

export interface GoalTransactionsTabProps {
  goal: Goal;
  formatCurrency: (value: number) => string;
  canContribute: boolean;
  canLinkTransactions: boolean;
  setContributionModalOpen: Dispatch<SetStateAction<boolean>>;
  setLinkModalOpen: Dispatch<SetStateAction<boolean>>;
  linkDisabledReason: string | null;
  goalTransactions: GoalDetailData["goalTransactions"];
  unlinkTransaction: { mutate: (id: string) => void; isPending: boolean };
  contributions: GoalDetailData["contributions"];
  usesContributionSource: boolean;
  contributionsRead: GoalDependentReadState;
  linkedTransactionsRead: GoalDependentReadState;
  paymentsRead: GoalDependentReadState;
  debtAccountId: string;
  paymentTransactions: Array<{
    id: string;
    name: string;
    date: string;
    amount: MoneyDto;
  }>;
}

export function GoalTransactionsTab({
  goal,
  formatCurrency,
  canContribute,
  canLinkTransactions,
  setContributionModalOpen,
  setLinkModalOpen,
  linkDisabledReason,
  goalTransactions,
  unlinkTransaction,
  contributions,
  usesContributionSource,
  contributionsRead,
  linkedTransactionsRead,
  paymentsRead,
  debtAccountId,
  paymentTransactions,
}: GoalTransactionsTabProps) {
  const linkedTransactions = (
    <GoalDependentRead label="linked transactions" read={linkedTransactionsRead}>
      <TransactionsList
        items={goalTransactions}
        formatCurrency={formatCurrency}
        onUnlink={linkedTransactionsRead.status === "ready" ? (transactionId) => unlinkTransaction.mutate(transactionId) : undefined}
        unlinking={unlinkTransaction.isPending}
      />
    </GoalDependentRead>
  );

  // The server takes a contribution back only for a member who sees all of the
  // goal's progress, and one that came from a link is taken back by unlinking.
  const canReverse = contributionsRead.status === "ready" && linkedTransactionsRead.status === "ready" &&
    (goal.type === "save_up" || usesContributionSource) && !goal.isArchived && !isGoalProgressHidden(goal);
  const contributionHistory = (
    <GoalDependentRead label="contribution history" read={contributionsRead}>
      <ContributionHistoryList
        goalId={goal.id}
        items={contributions}
        formatCurrency={formatCurrency}
        canReverse={canReverse}
        linkedTransactionIds={new Set(goalTransactions.map((link) => link.transactionId))}
      />
    </GoalDependentRead>
  );

  if (goal.type === "save_up") {
    return (
      <>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-medium">Linked transactions</h3>
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() => setContributionModalOpen(true)}
              disabled={!canContribute}
            >
              Add Contribution
            </Button>
            <Button
              size="sm"
              onClick={() => setLinkModalOpen(true)}
              disabled={!canLinkTransactions}
            >
              Link transaction
            </Button>
          </div>
        </div>
        {linkDisabledReason ? (
          <p className="text-xs text-muted-foreground mb-3">
            {linkDisabledReason}
          </p>
        ) : null}
        {linkedTransactions}
        <h3 className="mt-6 mb-4 text-sm font-medium">Contribution history</h3>
        {contributionHistory}
      </>
    );
  }

  if (goal.type === "investment") {
    return (
      <>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-medium">Contribution history</h3>
        </div>
        {contributionHistory}

        {usesContributionSource ? (
          <>
            <div className="flex items-center justify-between mt-6 mb-4">
              <h3 className="text-sm font-medium">Linked transactions</h3>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  onClick={() => setContributionModalOpen(true)}
                  disabled={!canContribute}
                >
                  Add Contribution
                </Button>
                <Button
                  size="sm"
                  onClick={() => setLinkModalOpen(true)}
                  disabled={!canLinkTransactions}
                >
                  Link transaction
                </Button>
              </div>
            </div>
            {linkDisabledReason ? (
              <p className="text-xs text-muted-foreground mb-3">
                {linkDisabledReason}
              </p>
            ) : null}
            {linkedTransactions}
          </>
        ) : (
          <p className="text-sm text-muted-foreground mt-4">
            Linked transactions are disabled for holdings-synced investment
            goals.
          </p>
        )}
      </>
    );
  }

  // pay_down type
  return (
    <>
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-medium">Payment history</h3>
      </div>
      {debtAccountId ? (
        <GoalDependentRead label="payments" read={paymentsRead}>
          <PaymentHistoryList items={paymentTransactions} formatCurrency={formatCurrency} />
        </GoalDependentRead>
      ) : (
        <p className="text-sm text-muted-foreground">
          No debt account assigned.
        </p>
      )}
    </>
  );
}
