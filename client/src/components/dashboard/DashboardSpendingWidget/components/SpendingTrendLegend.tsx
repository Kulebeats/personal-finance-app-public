import type { ComparisonAvailability } from "../spendingTrend";

export function SpendingTrendLegend({ comparison }: { comparison: ComparisonAvailability }) {
  return (
    <div className="mt-4 flex flex-wrap justify-center gap-x-6 gap-y-2">
      {(comparison === "available" || comparison === "partial") && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <div
            className="w-3 h-1 rounded-full"
            style={{ backgroundColor: "hsl(var(--chart-neutral))" }}
          ></div>
          Previous period
        </div>
      )}
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        <div
          className="w-3 h-1 rounded-full"
          style={{ backgroundColor: "hsl(var(--chart-5))" }}
        ></div>
        Selected period
      </div>
      {comparison === "unavailable" && (
        <p className="w-full text-center text-xs text-muted-foreground">Previous period unavailable.</p>
      )}
      {comparison === "partial" && (
        <p className="w-full text-center text-xs text-muted-foreground">Some previous-period values are unavailable.</p>
      )}
    </div>
  );
}
