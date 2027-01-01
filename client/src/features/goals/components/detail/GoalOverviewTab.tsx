import type { Dispatch, SetStateAction } from "react";

import { Button } from "@/components/ui/button";

import { DebtStrategyComparison } from "../DebtStrategyComparison";
import { GoalDetailsSection } from "../GoalDetailsSection";
import { PayoffPlanner } from "./PayoffPlanner";
import type { DebtStrategies } from "./useDebtStrategies";
import type { GoalDetailData } from "./useGoalDetailData";
import type { PayoffPlans } from "./usePayoffPlans";

export interface GoalOverviewTabProps {
  goal: NonNullable<GoalDetailData["goal"]>;
  formatCurrency: (value: number) => string;
  onEdit: () => void;
  onClose: () => void;
  percentComplete: number;
  progressAmount: number;
  targetAmount: number;
  remainingAmount: number;
  usesHoldings: boolean;
  payoffPlans: PayoffPlans;
  debtStrategies: DebtStrategies;
  contributionEnabled: boolean;
  hasAutoSyncAssignments: boolean;
  canContribute: boolean;
  setContributionModalOpen: Dispatch<SetStateAction<boolean>>;
}

export function GoalOverviewTab({
  goal,
  formatCurrency,
  onEdit,
  onClose,
  percentComplete,
  progressAmount,
  targetAmount,
  remainingAmount,
  usesHoldings,
  payoffPlans,
  debtStrategies,
  contributionEnabled,
  hasAutoSyncAssignments,
  canContribute,
  setContributionModalOpen,
}: GoalOverviewTabProps) {
  return (
    <GoalDetailsSection
      goal={goal}
      formatCurrency={formatCurrency}
      onEdit={onEdit}
      onClose={onClose}
      percentComplete={percentComplete}
      progressAmount={progressAmount}
      targetAmount={targetAmount}
      remainingAmount={remainingAmount}
      usesHoldings={!!usesHoldings}
    >
      {goal.type === "pay_down" ? (
        <div className="mt-4 space-y-4">
          <PayoffPlanner plans={payoffPlans} formatCurrency={formatCurrency} />

          <DebtStrategyComparison strategies={debtStrategies} formatCurrency={formatCurrency} />
        </div>
      ) : null}

      {contributionEnabled ? (
        <div className="border rounded-lg p-4 space-y-3 flex items-center justify-between">
          <div>
            <div className="text-sm font-medium">Add contribution</div>
            {hasAutoSyncAssignments ? (
              <p className="text-xs text-muted-foreground">
                Contributions are disabled for goals with auto-synced
                accounts.
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Manually add a contribution to this goal.
              </p>
            )}
          </div>
          {!hasAutoSyncAssignments && (
            <Button
              size="sm"
              onClick={() => setContributionModalOpen(true)}
              disabled={!canContribute}
            >
              Add Contribution
            </Button>
          )}
        </div>
      ) : null}
    </GoalDetailsSection>
  );
}
