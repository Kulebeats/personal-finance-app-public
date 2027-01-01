import { useState } from "react";
import { parseMoney } from "@/lib/utils";

import { useDebtStrategies } from "./useDebtStrategies";
import type { useGoalDetailData } from "./useGoalDetailData";
import { usePayoffPlans } from "./usePayoffPlans";

function parseAmount(value?: string | number | null) {
  return parseMoney(value);
}

export function useGoalDetailState(
  goalId: string,
  data: ReturnType<typeof useGoalDetailData>
) {
  const [assignmentType, setAssignmentType] = useState<
    "full_balance" | "partial_balance"
  >("full_balance");
  const [assignmentAccountId, setAssignmentAccountId] = useState("");
  const [partialAmount, setPartialAmount] = useState("");

  const payoffPlans = usePayoffPlans(goalId, data.goal);
  const debtStrategies = useDebtStrategies(data.goal, data.payDownGoals, data.payDownGoalsRead);

  const canAssign =
    data.dependentReads.assignments.status === "ready" &&
    !!assignmentAccountId &&
    (assignmentType === "full_balance" ||
      (assignmentType === "partial_balance" &&
        parseAmount(partialAmount) > 0));

  const handleAssign = () => {
    if (!canAssign) return;

    data.assignAccount.mutate({
      accountId: assignmentAccountId,
      assignmentType,
      partialAmount:
        assignmentType === "partial_balance" && partialAmount
          ? { amount: partialAmount, currency: data.goalCurrency }
          : null,
      autoUpdate: assignmentType === "full_balance",
    });

    setAssignmentAccountId("");
    setPartialAmount("");
  };

  return {
    assignmentType,
    setAssignmentType,
    assignmentAccountId,
    setAssignmentAccountId,
    partialAmount,
    setPartialAmount,
    canAssign,
    handleAssign,
    payoffPlans,
    debtStrategies,
  };
}
