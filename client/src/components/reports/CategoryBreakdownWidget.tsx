import { PieChart, Pie, Cell } from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Loader2 } from "lucide-react";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { userErrorMessage } from "@/lib/errorCopy";
import { useState } from "react";
import { useReportsSpendingBreakdown, useCurrentYearRange } from "@/hooks/use-reports";
import { cn } from "@/lib/utils";
import { ChartA11yToggle } from "./shared/ChartA11yToggle";
import { ChartDataTable } from "./shared/ChartDataTable";
import { TargetActivityBreakdown } from "./TargetActivityBreakdown";
import { CHART_COLORS } from "@/features/reports";

// Nivo pie data item type
interface PieDataItem {
  id: string;
  label: string;
  value: number;
  color: string;
}

const invalidBreakdown = new Error("Invalid breakdown response");

const ModernPie = ({
  data,
  title,
  isLoading,
  isPaused,
  error,
  onRetry,
  formatter,
  emptyMessage,
  widgetId,
}: {
  data: PieDataItem[];
  title: string;
  isLoading?: boolean;
  isPaused: boolean;
  error?: Error | null;
  onRetry: () => void;
  formatter?: (value: number) => string;
  emptyMessage?: string;
  widgetId: string;
}) => {
  const [showTable, setShowTable] = useState(false);
  const tableId = `${widgetId}-table`;

  const chartConfig = data.reduce((acc, item) => {
    acc[item.id] = { label: item.label, color: item.color };
    return acc;
  }, {} as ChartConfig);

  const tableColumns = [
    { key: "label", label: "Category", align: "left" as const },
    {
      key: "value",
      label: "Value",
      align: "right" as const,
      format: (val: unknown) =>
        formatter ? formatter(val as number) : String(val),
    },
  ];

  return (
    <Card
      className="shadow-sm border-border/50 bg-card h-[300px] outline-none focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2"
      tabIndex={0}
      role="region"
      aria-label={title}
    >
      <CardHeader className="pb-2 flex flex-row items-center justify-between">
        <CardTitle className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          {title}
        </CardTitle>
        {data.length > 0 && !isLoading && !error && (
          <ChartA11yToggle
            showTable={showTable}
            onToggle={setShowTable}
            tableId={tableId}
          />
        )}
      </CardHeader>
      <CardContent className="h-[240px] overflow-auto">
        {isPaused ? (
          <p role="status" className="p-4 text-center text-sm text-muted-foreground">Waiting for a connection to load this report.</p>
        ) : isLoading ? (
          <div className="flex items-center justify-center h-full">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : error ? (
          <WidgetErrorState
            title="Unable to load breakdown"
            message={userErrorMessage(error, "The report could not be loaded. Try again.")}
            onRetry={onRetry}
            className="border-none shadow-none"
          />
        ) : data.length === 0 ? (
          <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
            {emptyMessage ?? "No data for the selected period"}
          </div>
        ) : showTable ? (
          <ChartDataTable
            id={tableId}
            caption={title}
            columns={tableColumns}
            data={data as unknown as Record<string, unknown>[]}
          />
        ) : (
          <>
            <ChartContainer
              config={chartConfig}
              className="mx-auto w-full"
              style={{ height: 180 }}
            >
              <PieChart>
                <Pie
                  data={data}
                  dataKey="value"
                  nameKey="id"
                  innerRadius={45}
                  outerRadius={75}
                  paddingAngle={2}
                  strokeWidth={2}
                >
                  {data.map((d) => (
                    <Cell key={d.id} fill={d.color} />
                  ))}
                </Pie>
                <ChartTooltip
                  content={
                    <ChartTooltipContent
                      nameKey="id"
                      labelKey="id"
                      formatter={(value) =>
                        formatter ? formatter(Number(value)) : String(value)
                      }
                    />
                  }
                />
              </PieChart>
            </ChartContainer>
            <div className="flex justify-center gap-4 text-xs">
              {data.slice(0, 3).map((d) => (
                <div key={d.id} className="flex items-center gap-1">
                  <div
                    className="w-2 h-2 rounded-full"
                    style={{ backgroundColor: d.color }}
                  />
                  <span className="truncate max-w-[80px]">{d.label}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
};

// Color palette for categories
// Using imported CHART_COLORS from constants

export default function CategoryBreakdownWidget({
  showSavingsBreakdown = true,
}: { showSavingsBreakdown?: boolean }) {
  const { from, to } = useCurrentYearRange();

  const expenses = useReportsSpendingBreakdown({
    from,
    to,
    groupBy: "categoryGroup",
    limit: 8,
  });
  const income = useReportsSpendingBreakdown({
    from,
    to,
    type: "income",
    groupBy: "categoryGroup",
    limit: 8,
  });
  const expensesLoading = expenses.isLoading || expenses.isFetching || expenses.isPaused;
  const incomeLoading = income.isLoading || income.isFetching || income.isPaused;
  const expensesError = expenses.error ??
    (!expensesLoading && !Array.isArray(expenses.data?.items) ? invalidBreakdown : null);
  const incomeError = income.error ??
    (!incomeLoading && !Array.isArray(income.data?.items) ? invalidBreakdown : null);
  const expensesData = expensesLoading || expensesError ? undefined : expenses.data;
  const incomeData = incomeLoading || incomeError ? undefined : income.data;

  const expensePieData =
    expensesData?.items.map((item, index) => ({
      id: item.id,
      label: item.label,
      value: item.percent,
      color: item.color || CHART_COLORS[index % CHART_COLORS.length],
    })) ?? [];

  const incomePieData =
    incomeData?.items.map((item, index) => ({
      id: item.id,
      label: item.label,
      value: item.percent,
      color: item.color || CHART_COLORS[index % CHART_COLORS.length],
    })) ?? [];

  return (
    <div className={cn(
      "grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2",
      showSavingsBreakdown ? "col-span-full xl:grid-cols-3" : "md:col-span-2",
    )}>
      <ModernPie
        data={expensePieData}
        title="Expenses Breakdown"
        isLoading={expensesLoading}
        isPaused={expenses.isPaused}
        error={expensesError}
        onRetry={() => void expenses.refetch()}
        formatter={(v) => `${v.toFixed(1)}%`}
        emptyMessage="No expense data for this period"
        widgetId="expenses-breakdown"
      />
      <ModernPie
        data={incomePieData}
        title="Income Breakdown"
        isLoading={incomeLoading}
        isPaused={income.isPaused}
        error={incomeError}
        onRetry={() => void income.refetch()}
        formatter={(v) => `${v.toFixed(1)}%`}
        emptyMessage="No income data for this period"
        widgetId="income-breakdown"
      />
      {showSavingsBreakdown && (
        <TargetActivityBreakdown
          metric="savingsContributions"
          title="Savings Breakdown"
          className="min-w-0 md:col-span-2 xl:col-span-1"
        />
      )}
    </div>
  );
}
