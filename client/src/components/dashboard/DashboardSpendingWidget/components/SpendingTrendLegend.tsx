// DashboardSpendingWidget: legend under the spending trend chart.
export function SpendingTrendLegend({ showCompare }: { showCompare: boolean }) {
  return (
    <div className="flex justify-center gap-6 mt-4">
      {showCompare && (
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
    </div>
  );
}
