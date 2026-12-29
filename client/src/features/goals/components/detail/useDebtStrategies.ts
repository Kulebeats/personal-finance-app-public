import { useMemo, useState } from "react";
import { useDebtStrategy, type Goal } from "@/hooks/useGoals";
import { parseMoney } from "@/lib/utils";
import type { DebtStrategyResult, StrategyRow } from "../GoalDetailTypes";
import { isGoalProgressHidden } from "../GoalProgressHidden";

/**
 * Compares payoff orders for the debts in the open goal's own currency. One debt's payment moves on to
 * the next, so debts in another currency are left out and counted, never converted at a guessed rate (NEW-35).
 */
export function useDebtStrategies(goal: Goal | undefined, payDownGoals: Goal[]) {
  const { mutateAsync, isPending } = useDebtStrategy();
  const [result, setResult] = useState<{
    cohort: string; snowball: DebtStrategyResult; avalanche: DebtStrategyResult;
  } | null>(null);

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
  const cohort = JSON.stringify(debts);
  const current = result?.cohort === cohort ? result : null;
  const canRun = debts.length >= 2;

  const run = async () => {
    if (!canRun) return;
    try {
      const snowball = await mutateAsync({ method: "snowball", debts });
      const avalanche = await mutateAsync({ method: "avalanche", debts });
      setResult({ cohort, snowball, avalanche });
    } catch {
      return;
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
    canRun,
    isPending,
    otherCurrencyCount,
    run,
    snowballRows: toRows(current?.snowball),
    avalancheRows: toRows(current?.avalanche),
  };
}

export type DebtStrategies = ReturnType<typeof useDebtStrategies>;
