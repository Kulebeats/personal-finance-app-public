import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CalendarDays, ArrowRight } from "lucide-react";
import { useFormatters } from "@/contexts/SettingsContext";
import { useUpcomingBills } from "@/hooks/useRecurring";
import { isParsableMoneyString } from "@/lib/money";
import { useLocation } from "wouter";
import { formatInOwnUnit, sumInCurrency } from "@/features/recurring/recurringTotals";
import { isCurrencyCode } from "@shared/denomination";
import { isCanonicalImportDate } from "@shared/import-date";
import { WidgetErrorState } from "./WidgetErrorState";

function isBill(bill: unknown): boolean {
  if (!bill || typeof bill !== "object" ||
    !("id" in bill) || typeof bill.id !== "string" ||
    !("name" in bill) || typeof bill.name !== "string" ||
    !("nextDueDate" in bill) || typeof bill.nextDueDate !== "string" || !isCanonicalImportDate(bill.nextDueDate) ||
    !("amount" in bill) || !bill.amount || typeof bill.amount !== "object") return false;
  const amount = bill.amount;
  return "amount" in amount && typeof amount.amount === "string" && isParsableMoneyString(amount.amount) &&
    "currency" in amount && (amount.currency === null || isCurrencyCode(amount.currency));
}

export default function RecurringExpensesWidget() {
  const { formatCurrency, currency } = useFormatters();
  const [, setLocation] = useLocation();
  const {
    data,
    isLoading,
    isPending,
    isPlaceholderData,
    fetchStatus,
    error,
    refetch,
  } = useUpcomingBills(7);
  const paused = fetchStatus === "paused";
  const checking = paused || fetchStatus === "fetching" || isLoading || isPending;
  const upcomingBills = !error && !isLoading && !isPending && !isPlaceholderData &&
    Array.isArray(data) && data.every(isBill) ? data : undefined;

  if (!checking && (error || !upcomingBills)) {
    return (
      <WidgetErrorState
        title="Unable to load upcoming bills"
        message="We couldn't fetch your recurring schedule."
        onRetry={() => refetch()}
        className="h-full"
      />
    );
  }

  // FIN-05: only bills proven in the display currency are added to its total.
  const upcoming = upcomingBills && isCurrencyCode(currency)
    ? sumInCurrency(upcomingBills.map((bill) => bill.amount), currency)
    : undefined;

  return (
    <Card className="col-span-1 shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <CardTitle className="text-base font-semibold text-foreground">Upcoming Bills</CardTitle>
        <button
          onClick={() => setLocation("/recurring")}
          className="text-primary text-xs font-medium hover:underline flex items-center gap-1 max-md:min-h-11"
        >
            View All <ArrowRight className="w-3 h-3" />
        </button>
      </CardHeader>
      <CardContent>
        {paused && upcomingBills && (
          <p role="status" className="mb-4 text-xs text-muted-foreground">Offline. Showing last saved upcoming bills.</p>
        )}
        <div className="space-y-4">
          {!upcomingBills ? (
            <p role="status" className="text-xs text-muted-foreground">
              {paused ? "Connect to the internet to load upcoming bills." : "Loading upcoming bills…"}
            </p>
          ) : upcomingBills.length === 0 ? (
            <p className="text-xs text-muted-foreground">No upcoming bills</p>
          ) : (
            upcomingBills.map((bill) => {
              const dueDate = new Date(bill.nextDueDate);
              return (
                <button
                  key={bill.id}
                  type="button"
                  onClick={() => setLocation(`/recurring?ruleId=${bill.id}`)}
                  aria-label={`View recurring rule for ${bill.name}`}
                  className="w-full flex items-center justify-between group cursor-pointer text-left rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-md bg-muted flex items-center justify-center text-xs font-bold text-muted-foreground group-hover:bg-primary/10 group-hover:text-primary transition-colors">
                      {bill.name.charAt(0).toUpperCase()}
                    </div>
                    <div>
                      <div className="text-sm font-medium text-foreground">
                        {bill.name}
                      </div>
                      <div className="text-xs text-muted-foreground flex items-center gap-1">
                        <CalendarDays className="w-3 h-3" />{" "}
                        {dueDate.toLocaleDateString("en-US", {
                          month: "short",
                          day: "numeric",
                          timeZone: "UTC",
                        })}
                      </div>
                    </div>
                  </div>
                  <div className="text-sm font-semibold text-foreground">
                    {formatInOwnUnit(bill.amount, formatCurrency)}
                  </div>
                </button>
              );
            })
          )}
        </div>
        {upcoming && (
          <div className="mt-6 pt-4 border-t border-border flex justify-between text-xs">
            <span className="text-muted-foreground">Total upcoming (7 days)</span>
            <span className="font-semibold text-foreground">
              {formatInOwnUnit(upcoming.total, formatCurrency)}
            </span>
          </div>
        )}
        {upcomingBills && !upcoming && (
          <p role="status" className="mt-6 border-t border-border pt-4 text-xs text-muted-foreground">
            Total unavailable until the household currency is known.
          </p>
        )}
        {upcoming && upcoming.excludedCount > 0 && (
          <p className="mt-1 text-xs text-muted-foreground">
            {upcoming.excludedCount === 1
              ? `1 bill is not included because its amount is not confirmed in ${currency}.`
              : `${upcoming.excludedCount} bills are not included because their amounts are not confirmed in ${currency}.`}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
