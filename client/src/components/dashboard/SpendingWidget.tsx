import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";
import { Loader2 } from "lucide-react";
import { useFormatters } from "@/contexts/SettingsContext";
import {
  useReportsSpendingBreakdown,
  useCurrentMonthRange,
} from "@/hooks/use-reports";
import { WidgetErrorState } from "./WidgetErrorState";
import { readSpendingBreakdown } from "./spendingBreakdown";

// Theme-aware chart colors using CSS variables
const COLORS = [
  "hsl(var(--chart-1))",
  "hsl(var(--chart-2))",
  "hsl(var(--chart-5))",
  "hsl(var(--chart-4))",
  "hsl(var(--chart-neutral))",
];

export default function SpendingWidget() {
  const { formatCurrency } = useFormatters();
  const { from, to } = useCurrentMonthRange();
  const request = { from, to, groupBy: "categoryGroup", limit: 5 } as const;
  const { data, isLoading, isPending, error, refetch } = useReportsSpendingBreakdown(request);

  if (isLoading || isPending) {
    return (
      <Card className="col-span-1 shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300 flex flex-col justify-center items-center p-6">
        <div role="status" aria-label="Loading spending breakdown">
          <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </Card>
    );
  }

  const breakdown = error ? null : readSpendingBreakdown(data, request);
  const rows = breakdown?.items.map((item, index) => ({
    id: item.id,
    name: item.label,
    money: item.value,
    color: item.color || COLORS[index % COLORS.length],
  })) ?? [];
  // A pie can show positive spend only. Refunds keep their sign in the list and in the report total.
  const slices = rows.filter(row => !row.money.amount.startsWith("-"))
    .map(row => ({ ...row, value: Number(row.money.amount) }));

  if (!breakdown || slices.some(slice => !Number.isFinite(slice.value))) {
    return (
      <WidgetErrorState
        title="Unable to load categories"
        message="Failed to fetch spending breakdown."
        onRetry={() => { void refetch({ cancelRefetch: false }); }}
        className="col-span-1 shadow-sm border-border/50"
      />
    );
  }

  const chartData = slices.filter(slice => slice.value > 0);
  const legend = rows.filter((row, index) => index < 3 || row.money.amount.startsWith("-"));

  return (
    <Card className="col-span-1 flex h-full min-h-0 min-w-0 flex-col overflow-hidden shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
      <CardHeader className="shrink-0 pb-2">
        <CardTitle className="text-base font-semibold text-foreground">
          Top Categories
        </CardTitle>
      </CardHeader>
      <CardContent
        role="region"
        aria-label="Category spending"
        tabIndex={rows.length ? 0 : undefined}
        onKeyDown={event => {
          if (event.target === event.currentTarget && (event.key === " " || event.key === "Enter")) event.stopPropagation();
        }}
        onPointerDown={event => {
          if (event.pointerType === "touch") event.stopPropagation();
        }}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <span className="min-w-0 text-xs font-medium uppercase tracking-wide text-muted-foreground [overflow-wrap:anywhere]">
            Total
          </span>
          <span className="min-w-0 text-2xl font-bold text-foreground [overflow-wrap:anywhere]">
            {formatCurrency(breakdown.total.amount, breakdown.total.currency)}
          </span>
        </div>
        {chartData.length > 0 && <figure className="mt-2">
          <figcaption className="text-xs text-muted-foreground">
            Chart slices show positive net spending among the top categories. The total includes all categories and refunds.
          </figcaption>
          <div className="h-[200px] min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={chartData}
                  cx="50%"
                  cy="50%"
                  innerRadius={60}
                  outerRadius={80}
                  paddingAngle={5}
                  dataKey="value"
                  stroke="none"
                >
                  {chartData.map(entry => (
                    <Cell key={entry.id} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{
                    backgroundColor: "hsl(var(--popover))",
                    borderColor: "hsl(var(--border))",
                    borderRadius: "var(--radius)",
                    boxShadow: "var(--shadow-md)",
                    maxWidth: "12rem",
                    whiteSpace: "normal",
                    overflowWrap: "anywhere",
                  }}
                  itemStyle={{ color: "hsl(var(--foreground))" }}
                  formatter={(_value, _name, item) => {
                    const slice = item.payload as (typeof chartData)[number] | undefined;
                    return [slice ? formatCurrency(slice.money.amount, slice.money.currency) : "Unavailable", ""];
                  }}
                />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </figure>}
        {rows.length === 0 && <p className="mt-4 text-center text-sm text-muted-foreground">No category spending yet</p>}
        <div className="mt-4 space-y-2">
          {legend.map((item) => (
            <div
              key={item.id}
              className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-sm"
            >
              <div className="flex min-w-0 items-center gap-2">
                <div
                  className="w-3 h-3 shrink-0 rounded-full"
                  style={{ backgroundColor: item.color }}
                />
                <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{item.name}</span>
              </div>
              <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                {formatCurrency(item.money.amount, item.money.currency)}
              </span>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
