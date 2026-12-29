import { useEffect, useMemo, useState } from "react";
import { parseMoney } from "@/lib/utils";

import type { ScenarioKey } from "../GoalDetailTypes";
import { useDebtStrategies } from "./useDebtStrategies";
import { getScenarioData, useGoalDetailData } from "./useGoalDetailData";

function parseAmount(value?: string | number | null) {
  return parseMoney(value);
}

export function useGoalDetailState(
  data: ReturnType<typeof useGoalDetailData>
) {
  const [assignmentType, setAssignmentType] = useState<
    "full_balance" | "partial_balance"
  >("full_balance");
  const [assignmentAccountId, setAssignmentAccountId] = useState("");
  const [partialAmount, setPartialAmount] = useState("");

  const [customPayment, setCustomPayment] = useState("");
  const [customOneTime, setCustomOneTime] = useState("");
  const [scenarioKey, setScenarioKey] = useState<ScenarioKey>("current");

  const debtStrategies = useDebtStrategies(data.goal, data.payDownGoals, data.payDownGoalsRead);

  const scenarioData = useMemo(
    () =>
      getScenarioData(scenarioKey, data.payoffScenarios, data.calculatePayoff),
    [scenarioKey, data.payoffScenarios, data.calculatePayoff]
  );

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

  const handleCustomPayoff = () => {
    const monthlyPayment = parseAmount(customPayment);
    if (!Number.isFinite(monthlyPayment) || monthlyPayment <= 0) return;

    data.calculatePayoff.mutate(
      {
        monthlyPayment,
        oneTimePayment: customOneTime
          ? parseAmount(customOneTime)
          : undefined,
      },
      {
        onSuccess: () => {
          setScenarioKey("custom");
        },
      }
    );
  };

  useEffect(() => {
    if (scenarioKey === "custom") {
      const hasCustom =
        !!data.calculatePayoff.data || !!data.payoffScenarios.data?.custom;
      if (!hasCustom) {
        setScenarioKey("current");
      }
    }
  }, [data.calculatePayoff.data, data.payoffScenarios.data, scenarioKey]);

  return {
    assignmentType,
    setAssignmentType,
    assignmentAccountId,
    setAssignmentAccountId,
    partialAmount,
    setPartialAmount,
    customPayment,
    setCustomPayment,
    customOneTime,
    setCustomOneTime,
    scenarioKey,
    setScenarioKey,
    scenarioData,
    canAssign,
    handleAssign,
    handleCustomPayoff,
    debtStrategies,
  };
}
