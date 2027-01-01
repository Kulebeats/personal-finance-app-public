import { Button } from "@/components/ui/button";
import { DebtStrategyPanel } from "./DebtStrategyPanel";
import { GoalDependentRead } from "./detail/GoalDependentRead";
import type { DebtStrategies } from "./detail/useDebtStrategies";

export function DebtStrategyComparison({
  strategies,
  formatCurrency,
}: {
  strategies: DebtStrategies;
  formatCurrency: (amount: number) => string;
}) {
  const { read, hasEnoughDebts, canRun, isPending, hasFailed, otherCurrencyCount, run, snowballRows, avalancheRows } = strategies;
  return (
    <div className="border rounded-lg p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-sm font-medium">Debt strategy comparison</div>
          <div className="text-xs text-muted-foreground">
            Uses your current pay down goals in this goal's currency.
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={run} disabled={!canRun || isPending}>
          {isPending ? "Running..." : "Run strategies"}
        </Button>
      </div>
      <GoalDependentRead label="your pay down goals" read={read}>
        {otherCurrencyCount > 0 ? (
          <p className="text-xs text-muted-foreground">
            {otherCurrencyCount === 1
              ? "1 pay down goal in another currency is not included."
              : `${otherCurrencyCount} pay down goals in other currencies are not included.`}
          </p>
        ) : null}
        {!hasEnoughDebts ? (
          <p className="text-xs text-muted-foreground">
            Add at least two pay down goals in this currency to compare snowball and avalanche.
          </p>
        ) : hasFailed ? (
          <p role="alert" className="text-sm text-muted-foreground">
            Unable to compare these strategies. Please run them again.
          </p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            <DebtStrategyPanel title="Snowball" rows={snowballRows} formatCurrency={formatCurrency} />
            <DebtStrategyPanel title="Avalanche" rows={avalancheRows} formatCurrency={formatCurrency} />
          </div>
        )}
      </GoalDependentRead>
    </div>
  );
}
