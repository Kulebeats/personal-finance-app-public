import type { Dispatch, SetStateAction } from "react";

import { Button } from "@/components/ui/button";
import { TransfersList } from "../GoalHistoryList";
import type { GoalDetailData } from "./useGoalDetailData";
import { GoalDependentRead, type GoalDependentReadState } from "./GoalDependentRead";

export interface GoalTransfersTabProps {
  goalId: string;
  formatCurrency: (value: number) => string;
  transfers: GoalDetailData["transfers"];
  read: GoalDependentReadState;
  setTransferOpen: Dispatch<SetStateAction<boolean>>;
  transferDisabled: boolean;
  transferDisabledReason: string | null;
}

export function GoalTransfersTab({
  goalId,
  formatCurrency,
  transfers,
  read,
  setTransferOpen,
  transferDisabled,
  transferDisabledReason,
}: GoalTransfersTabProps) {
  return (
    <>
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-medium">Transfers</h3>
        <Button
          size="sm"
          onClick={() => setTransferOpen(true)}
          disabled={transferDisabled}
        >
          New transfer
        </Button>
      </div>
      {transferDisabledReason ? (
        <p className="text-xs text-muted-foreground mb-3">
          {transferDisabledReason}
        </p>
      ) : null}
      <GoalDependentRead label="transfers" read={read}>
        <TransfersList transfers={transfers} goalId={goalId} formatCurrency={formatCurrency} />
      </GoalDependentRead>
    </>
  );
}
