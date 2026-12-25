import { throwIfResNotOk } from "@/lib/queryClient";
import { protectedFetch } from "@/lib/protected-fetch";
import { useLayoutEffect, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { NetWorthData, RecapHistorySpending, WeeklyRecapHistoryData } from "@shared/weekly-recap";
import type { MoneyDto } from "@shared/money";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Loader2, TrendingUp, TrendingDown, Calendar } from "lucide-react";
import { useFormatters } from "@/contexts/SettingsContext";
import { cn } from "@/lib/utils";
import { formatCapturedWorth, formatPreviousWorth, snapshotCalendarDate } from "./formatCapturedWorth";
import { formatSpendingMoney } from "./formatSpendingMoney";

type RecapWeek = WeeklyRecapHistoryData["history"][number];

const weekKey = (week: RecapWeek) => `${week.weekStart}-${week.weekEnd}`;
const weekButtonId = (week: RecapWeek) => `recap-week-${week.weekStart}`;

function isRecapWeek(week: Partial<RecapWeek> | null): boolean {
  return typeof week?.weekStart === "string" && typeof week.weekEnd === "string" && Boolean(week.summary?.netWorth);
}

async function fetchRecapHistory(signal: AbortSignal): Promise<WeeklyRecapHistoryData> {
  const response = await protectedFetch("/api/weekly-recap/history", { credentials: "include", signal });
  await throwIfResNotOk(response);
  const history: unknown = (await response.json())?.data?.history;
  if (!Array.isArray(history) || !history.every(isRecapWeek)) throw new Error("Unexpected recap history response");
  return { history };
}

function formatWeekLabel({ weekStart, weekEnd }: RecapWeek): string {
  const formatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
  return `${formatter.format(snapshotCalendarDate(weekStart))} - ${formatter.format(snapshotCalendarDate(weekEnd))}`;
}

function useHistoryFormatters() {
  const { formatCurrency } = useFormatters();
  return {
    formatWorth: (value: number | null, worth: NetWorthData, money?: MoneyDto | null) => value === null
      ? "Historical net worth is unavailable" : formatCapturedWorth(money?.amount ?? value, money?.currency ?? worth.currency, formatCurrency),
    formatPrevious: (worth: NetWorthData) => formatPreviousWorth(worth, formatCurrency),
    formatSpending: (summary: RecapHistorySpending) =>
      "spendingUnavailableReason" in summary && summary.spendingUnavailableReason === "MISSING_FX_RATE"
        ? "Amount unavailable (missing exchange rate)"
        : formatSpendingMoney(summary.spendingMoney, formatCurrency),
  };
}

function WeekSummary({ week }: { week: RecapWeek }) {
  const { formatWorth, formatPrevious, formatSpending } = useHistoryFormatters();
  const worth = week.summary.netWorth;
  const previousWorth = formatPrevious(worth);
  const isPositive = worth.change !== null && worth.change >= 0;

  return (
    <CardContent className="space-y-3">
      <div>
        <p className="text-xs text-muted-foreground mb-1">Net Worth</p>
        <p className="text-xl font-bold">{formatWorth(worth.current, worth, worth.currentMoney)}</p>
        {worth.asOf && <p className="text-xs text-muted-foreground">Snapshot {worth.asOf}</p>}
        {worth.change === null && previousWorth !== null && <p className="text-xs text-muted-foreground">
          Previous snapshot {worth.previousAsOf}: {previousWorth}
        </p>}
        {worth.change === null ? <p className="text-xs text-muted-foreground">
          {previousWorth === null ? "Previous period unavailable" : "Comparison unavailable"}
        </p> : <div
          className={cn(
            "flex items-center gap-1 text-xs font-medium mt-1",
            isPositive ? "text-emerald-500" : "text-rose-500"
          )}
        >
          {isPositive ? <TrendingUp className="w-3 h-3" aria-hidden="true" /> : <TrendingDown className="w-3 h-3" aria-hidden="true" />}
          <span>
            {isPositive ? "+" : ""}
            {formatWorth(worth.change, worth, worth.changeMoney)}
            {worth.changePercent !== null && ` (${worth.changePercent.toFixed(1)}%)`}
          </span>
        </div>}
      </div>

      <div>
        <p className="text-xs text-muted-foreground mb-1">Spending</p>
        <p className="text-lg font-semibold">{formatSpending(week.summary)}</p>
      </div>
    </CardContent>
  );
}

function WeekDetails({ week, id, onClose }: { week: RecapWeek; id: string; onClose: () => void }) {
  const openerId = weekButtonId(week);
  // Closing, or a new access check, removes these details: hand their focus back to the week's button.
  useLayoutEffect(() => () => {
    if (document.getElementById(id)?.contains(document.activeElement)) document.getElementById(openerId)?.focus();
  }, [id, openerId]);
  const { formatWorth, formatPrevious, formatSpending } = useHistoryFormatters();
  const worth = week.summary.netWorth;
  const previousWorth = formatPrevious(worth);
  const isPositive = worth.change !== null && worth.change >= 0;

  return (
    <Card id={id}>
      <CardHeader>
        <CardTitle>Week Details</CardTitle>
        <CardDescription>{formatWeekLabel(week)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-3 p-4 bg-muted/50 rounded-lg">
          <div>
            <p className="text-sm text-muted-foreground">Net Worth</p>
            <p className="text-2xl font-bold">{formatWorth(worth.current, worth, worth.currentMoney)}</p>
            {worth.change === null && previousWorth !== null && <p>
              Previous snapshot {worth.previousAsOf}: {previousWorth}
            </p>}
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Change</p>
            <p className={cn("text-xl font-semibold", worth.change !== null && (isPositive ? "text-emerald-500" : "text-rose-500"))}>
              {isPositive ? "+" : ""}
              {worth.change !== null ? formatWorth(worth.change, worth, worth.changeMoney)
                : previousWorth === null ? "Previous period unavailable" : "Comparison unavailable"}
            </p>
          </div>
        </div>

        <div className="p-4 bg-muted/50 rounded-lg">
          <p className="text-sm text-muted-foreground">Total Spending</p>
          <p className="text-2xl font-bold">{formatSpending(week.summary)}</p>
        </div>

        <Button variant="outline" className="w-full" onClick={onClose}>Close Details</Button>
      </CardContent>
    </Card>
  );
}

/** Past weeks, shown inside the Weekly Recap dialog (WeeklyRecapWizard.tsx) and read only while it shows them. */
export default function WeeklyRecapHistory() {
  const queryClient = useQueryClient();
  // Store only a key, bound to the session-owned client. A refetch always renders
  // the latest projection; replacing identity/role cannot retain the old object.
  const [selection, setSelection] = useState<{ key: string; client: QueryClient } | null>(null);

  const { data, fetchStatus, error, refetch } = useQuery<WeeklyRecapHistoryData>({
    queryKey: ["weekly-recap-history"],
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchInterval: 60_000,
    queryFn: ({ signal }) => fetchRecapHistory(signal),
  });

  const isChecking = fetchStatus !== "idle";
  const history = error ? [] : data?.history ?? [];
  const selectedKey = selection?.client === queryClient ? selection.key : null;

  return (
    <div className="space-y-4 pb-2">
      <div>
        <h2 className="text-xl font-bold mb-1">Weekly Recap History</h2>
        <p className="text-sm text-muted-foreground">View your past weekly financial summaries</p>
      </div>

      {isChecking && (
        <div role="status" className="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>Checking current access to recap history…</span>
        </div>
      )}

      {!isChecking && error && (
        <div role="alert" className="text-center py-8 space-y-4">
          <p className="text-destructive">Unable to refresh recap history.</p>
          <Button onClick={() => { void refetch(); }}>Retry</Button>
        </div>
      )}

      {/* While access is checked again, each week keeps its button, so keyboard focus
          stays put, and every figure is withheld. A refusal removes the weeks. */}
      {history.map((week, index) => {
        const isSelected = selectedKey === weekKey(week);
        const showDetails = isSelected && !isChecking;
        const detailsId = `recap-details-${week.weekStart}`;
        const isCurrent = index === 0;

        return (
          <div key={weekKey(week)} className="space-y-4">
            <Card
              className={cn(
                "relative transition-all hover:shadow-lg focus-within:ring-2 focus-within:ring-ring",
                isCurrent && "border-primary",
                isSelected && "ring-2 ring-primary"
              )}
            >
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center justify-between text-base">
                  <span className="flex items-center gap-2">
                    <Calendar className="w-4 h-4" aria-hidden="true" />
                    {/* The button's ::after covers the card, so all of it stays clickable. */}
                    <button
                      type="button"
                      id={weekButtonId(week)}
                      className="text-left focus:outline-none after:absolute after:inset-0"
                      aria-expanded={showDetails}
                      aria-controls={showDetails ? detailsId : undefined}
                      onClick={() => setSelection(isSelected ? null : { key: weekKey(week), client: queryClient })}
                    >
                      {formatWeekLabel(week)}
                    </button>
                  </span>
                  {isCurrent && <span className="text-xs font-normal text-primary">Current</span>}
                </CardTitle>
                <CardDescription className="text-xs">{snapshotCalendarDate(week.weekStart).getFullYear()}</CardDescription>
              </CardHeader>
              {!isChecking && <WeekSummary week={week} />}
            </Card>
            {showDetails && <WeekDetails week={week} id={detailsId} onClose={() => setSelection(null)} />}
          </div>
        );
      })}

      {!isChecking && !error && history.length === 0 && (
        <div className="text-center py-12 text-muted-foreground">
          <Calendar className="w-12 h-12 mx-auto mb-4 opacity-50" aria-hidden="true" />
          <p>No historical recaps available yet</p>
          <p className="text-sm mt-2">Check back next week!</p>
        </div>
      )}
    </div>
  );
}
