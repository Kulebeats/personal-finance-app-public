import { Card } from "@/components/ui/card";
import { useAvailableFunds, type AvailableFundsResponse } from "@/hooks/useGoals";
import { useFormatters } from "@/contexts/SettingsContext";
import { PiggyBank } from "lucide-react";
import { sumMoneyValues, toMoneyNumber } from "@/lib/money";

/** What is available in each currency, in the order the accounts are listed: amounts in different currencies are never added. */
function availableByCurrency(rows: AvailableFundsResponse[]) {
  const currencies = Array.from(new Set(rows.map((row) => row.currency)));
  return currencies.map((currency) => ({
    currency,
    available: sumMoneyValues(
      rows.filter((row) => row.currency === currency).map((row) => row.availableAmount),
    ).toNumber(),
  }));
}

export function AvailableFundsDashboard() {
  const { formatCurrency } = useFormatters();
  const { data, isLoading, isError } = useAvailableFunds();
  const totals = availableByCurrency(data ?? []);

  return (
    <Card className="p-5 space-y-4">
      <div className="flex flex-col gap-1">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            Available funds
          </h3>
          <p className="text-xs text-muted-foreground">
            Funds ready to allocate to your goals.
          </p>
        </div>
        {totals.length > 0 && (
          <div className="mt-2">
            {totals.map(({ currency, available }) => (
              <div key={currency} className="text-3xl font-bold tracking-tight text-foreground">
                {formatCurrency(available, currency)}
              </div>
            ))}
            <div className="flex items-center gap-1 text-xs text-muted-foreground mt-1">
              <PiggyBank className="h-3 w-3" />
              <span>
                {totals.length > 1
                  ? "Total available in each currency"
                  : "Total available across all accounts"}
              </span>
            </div>
          </div>
        )}
      </div>

      {isError && (
        <p role="alert" className="text-sm text-muted-foreground">
          {data
            ? "Available funds could not be refreshed. These figures may be out of date."
            : "Available funds could not be loaded. Reload the page to try again."}
        </p>
      )}

      {isLoading ? (
        <div className="space-y-3">
          <div className="h-4 w-40 bg-muted rounded animate-pulse" />
          <div className="h-4 w-56 bg-muted rounded animate-pulse" />
          <div className="h-4 w-48 bg-muted rounded animate-pulse" />
        </div>
      ) : data?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No account balances available yet.
        </p>
      ) : (
        <div className="grid gap-3">
          {(data ?? []).map((row) => (
            <div
              key={row.accountId}
              className="flex items-center justify-between gap-4 rounded-lg border px-3 py-2"
            >
              <div>
                <div className="text-sm font-medium text-foreground">
                  {row.accountName}
                </div>
                <div className="text-xs text-muted-foreground">
                  Balance: {formatCurrency(toMoneyNumber(row.balance), row.currency)}
                </div>
              </div>
              <div className="text-right">
                <div className="text-xs text-muted-foreground">
                  Assigned {formatCurrency(toMoneyNumber(row.assignedAmount), row.currency)}
                </div>
                <div className="text-sm font-semibold text-foreground">
                  {formatCurrency(toMoneyNumber(row.availableAmount), row.currency)} available
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
