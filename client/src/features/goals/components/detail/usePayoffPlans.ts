import { useState } from "react";
import { goalKeys, usePayoffScenarios, type Goal } from "@/hooks/useGoals";
import type { ScenarioKey } from "../GoalDetailTypes";
import { isGoalProgressHidden } from "../GoalProgressHidden";
import { useCustomPayoff } from "./useCustomPayoff";
import { useGoalDetailRead } from "./useGoalDetailRead";

const SERVER_SCENARIOS: ScenarioKey[] = ["minimum", "current", "accelerated", "aggressive"];

/** Everything on the goal that the server works a payoff plan out from. */
function payoffTerms(goal: Goal | undefined): string | undefined {
  if (goal?.type !== "pay_down") return undefined;
  return JSON.stringify([goal.currency, goal.currentAmount, goal.interestRate, goal.minimumPayment,
    goal.monthlyPayment, goal.oneTimePayment]);
}

/** Plans are read for the debt's exact terms, so figures for earlier terms are never shown for new ones. */
export function usePayoffPlans(goalId: string, goal: Goal | undefined) {
  const terms = payoffTerms(goal);
  const scenarios = usePayoffScenarios(goalId, terms);
  const custom = useCustomPayoff(goalId, terms);
  const [chosen, setChosen] = useState<ScenarioKey>("current");
  const [wantsCustom, setWantsCustom] = useState(false);
  const read = useGoalDetailRead(goalKeys.payoffScenarios(goalId, terms), scenarios,
    scenarios.data ? [scenarios.data] : undefined);

  const availableScenarioKeys = custom.plan ? [...SERVER_SCENARIOS, "custom" as const] : SERVER_SCENARIOS;
  // Shown only while its plan is; a scenario chosen since the calculation started keeps its place.
  const scenarioKey = wantsCustom && custom.plan ? "custom" : chosen;
  const chooseScenario = (key: ScenarioKey) => {
    setWantsCustom(key === "custom");
    if (key !== "custom") setChosen(key);
  };

  return {
    read,
    // A failed recheck confirms nothing, so it offers a retry instead.
    isWithheld: (goal !== undefined && isGoalProgressHidden(goal)) || (scenarios.data === null && !scenarios.isError),
    availableScenarioKeys,
    scenarioKey,
    chooseScenario,
    scenario: (scenarioKey === "custom" ? custom.plan : scenarios.data?.[scenarioKey]) ?? null,
    custom: { ...custom, calculate: () => { chooseScenario("custom"); custom.calculate(); } },
  };
}

export type PayoffPlans = ReturnType<typeof usePayoffPlans>;
