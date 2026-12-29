import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDebtStrategy, type Goal } from "@/hooks/useGoals";
import { parseMoney } from "@/lib/utils";
import type { DebtStrategyResult, StrategyRow } from "../GoalDetailTypes";
import type { GoalDependentReadState } from "./GoalDependentRead";
import { isGoalProgressHidden } from "../GoalProgressHidden";

/**
 * Compares payoff orders for the debts in the open goal's own currency. One debt's payment moves on to
 * the next, so debts in another currency are left out and counted, never converted at a guessed rate (NEW-35).
 */
export function useDebtStrategies(goal: Goal | undefined, payDownGoals: Goal[], read: GoalDependentReadState) {
  const { mutateAsync, isPending } = useDebtStrategy();
  const [outcome, setOutcome] = useState<{
    cohort: string; result: { snowball: DebtStrategyResult; avalanche: DebtStrategyResult } | null;
  } | null>(null);
  const latestRun = useRef(0);

  const { debts, otherCurrencyCount } = useMemo(() => {
    const usable = payDownGoals
      // A withheld balance would enter the strategy as zero.
      .filter((item) => item.interestRate && item.minimumPayment && !isGoalProgressHidden(item))
      .map((item) => ({
        currency: item.currency,
        debt: {
          id: item.id,
          balance: Math.abs(parseMoney(item.currentAmount)),
          rate: parseMoney(item.interestRate),
          minPayment: parseMoney(item.minimumPayment),
        },
      }))
      .filter(({ debt }) => debt.balance > 0 && debt.minPayment >= 0);
    const sameCurrency = usable.filter(({ currency }) => goal !== undefined && currency === goal.currency);
    return { debts: sameCurrency.map(({ debt }) => debt), otherCurrencyCount: usable.length - sameCurrency.length };
  }, [goal, payDownGoals]);

  // A result belongs to the exact debts it was worked out from.
  const cohort = JSON.stringify({ currency: goal?.currency, debts });
  const current = outcome?.cohort === cohort ? outcome : null;
  const hasEnoughDebts = debts.length >= 2;
  const canRun = read.status === "ready" && hasEnoughDebts;

  // Once the debts change or are withdrawn, a run already on its way is over.
  useLayoutEffect(() => () => { latestRun.current += 1; }, [cohort]);

  const run = async () => {
    if (!canRun) return;
    const thisRun = latestRun.current + 1;
    latestRun.current = thisRun;
    setOutcome(null);
    try {
      const snowball = await mutateAsync({ method: "snowball", debts });
      if (latestRun.current !== thisRun) return;
      const avalanche = await mutateAsync({ method: "avalanche", debts });
      if (latestRun.current === thisRun) setOutcome({ cohort, result: { snowball, avalanche } });
    } catch {
      if (latestRun.current === thisRun) setOutcome({ cohort, result: null });
    }
  };

  const toRows = (strategy: DebtStrategyResult | undefined): StrategyRow[] =>
    [...(strategy ?? [])]
      .sort((a, b) => a.payoffOrder - b.payoffOrder)
      .map((item) => ({
        id: item.debtId,
        order: item.payoffOrder,
        name: payDownGoals.find(({ id }) => id === item.debtId)?.name ?? "Unknown",
        balance: debts.find(({ id }) => id === item.debtId)?.balance ?? null,
        payoffDate: item.payoffDate,
      }));

  return {
    read,
    hasEnoughDebts,
    canRun,
    isPending,
    hasFailed: current !== null && current.result === null,
    otherCurrencyCount,
    run,
    snowballRows: toRows(current?.result?.snowball),
    avalancheRows: toRows(current?.result?.avalanche),
  };
}

export type DebtStrategies = ReturnType<typeof useDebtStrategies>;
