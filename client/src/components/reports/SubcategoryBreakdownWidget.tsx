import React, { useState, useMemo } from "react";
import { PieChart, Pie, Cell } from "recharts";
import {
  TrendingUp,
  TrendingDown,
} from "lucide-react";
import {
  useReportsSubcategoryBreakdown,
  useCurrentYearRange,
} from "@/hooks/use-reports";
import { useCategories } from "@/hooks/use-settings";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { userErrorMessage } from "@/lib/errorCopy";
import { formatBreakdownMoney, readBreakdownMoney } from "./breakdownMoney";
import { TargetActivityBreakdown, type TargetActivityMetric } from "./TargetActivityBreakdown";
import { WidgetCard, ChartType } from "./shared/WidgetCard";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type CategoryMetric = "income" | "expense";
export type SubcategoryMetric = CategoryMetric | TargetActivityMetric;

interface SubcategoryBreakdownWidgetProps {
  onHide?: () => void;
  className?: string;
  metric: SubcategoryMetric;
  defaultChartType?: ChartType;
  title?: string;
  description?: string;
  groupId?: string; // Pre-filtered group ID
}

const invalidBreakdown = new Error("Invalid breakdown response");

export function SubcategoryBreakdownWidget({
  metric, defaultChartType, groupId, ...display
}: SubcategoryBreakdownWidgetProps) {
  if (metric === "savingsContributions" || metric === "debt") {
    return <TargetActivityBreakdown {...display} metric={metric} />;
  }
  return <CategorySubcategoryBreakdown {...display} metric={metric} groupId={groupId} defaultChartType={defaultChartType} />;
}

function CategorySubcategoryBreakdown({
  onHide,
  className,
  metric,
  defaultChartType = "progressBars",
  title: propTitle,
  description: propDescription,
  groupId: propGroupId,
}: Omit<SubcategoryBreakdownWidgetProps, "metric"> & { metric: CategoryMetric }) {
  const [chartType, setChartType] = useState<ChartType>(defaultChartType);
  const [selectedGroupId, setSelectedGroupId] = useState<string | undefined>(
    propGroupId
  );
  const { from, to } = useCurrentYearRange();

  // Fetch Category Groups (for the selector)
  const { data: categoriesData } = useCategories({
    type: metric === "income" ? "income" : "expenses",
  });

  const categoryGroups = useMemo(() => {
    if (!categoriesData?.groups) return [];
    return categoriesData.groups.filter((g) => !g.isArchived);
  }, [categoriesData]);

  const { data, isLoading, isFetching, isPaused, error, refetch } = useReportsSubcategoryBreakdown({
    from,
    to,
    type: metric,
    groupId: selectedGroupId,
  });
  const loading = isLoading || isFetching || isPaused;
  const breakdownError = error ?? (!loading && !Array.isArray(data?.items) ? invalidBreakdown : null);
  const breakdownData = loading || breakdownError ? undefined : data;

  const pieData = useMemo(() => {
    if (!breakdownData?.items) return [];
    return breakdownData.items.map((item) => {
      const money = readBreakdownMoney(item.value, breakdownData.range?.currency);
      const coordinate = money ? Number(money.amount) : NaN;
      return {
        id: item.id,
        label: item.label,
        money,
        value: Number.isFinite(coordinate) ? coordinate : null,
        percent: item.percent,
        color: item.color || `hsl(${Math.random() * 360}, 70%, 50%)`,
      };
    });
  }, [breakdownData]);

  const showPie = chartType === "donut" || chartType === "pie";
  const hasMissingGeometry = pieData.some((item) => item.value === null);
  const chartConfig = useMemo(
    () =>
      pieData.reduce((acc, item) => {
        acc[item.id] = { label: item.label, color: item.color };
        return acc;
      }, {} as ChartConfig),
    [pieData]
  );

  // Determine Title & Icon
  const getMetadata = () => {
    switch (metric) {
      case "income":
        return {
          title: propTitle || "Income Subcategories",
          desc: propDescription || "Breakdown of income streams",
          icon: <TrendingUp className="h-5 w-5 text-emerald-500" />,
        };
      case "expense":
        return {
          title: propTitle || "Expense Subcategories",
          desc: propDescription || "Detailed spending by subcategory",
          icon: <TrendingDown className="h-5 w-5 text-rose-500" />,
        };
    }
  };

  const metadata = getMetadata();

  return (
    <WidgetCard
      title={metadata.title}
      description={metadata.desc}
      icon={metadata.icon}
      onHide={onHide}
      className={className}
      isLoading={loading && !isPaused}
      chartType={chartType}
      availableChartTypes={["progressBars", "donut"]}
      onChartTypeChange={setChartType}
      action={
        metric === "expense" &&
        !propGroupId && (
          <Select
            value={selectedGroupId || "all"}
            onValueChange={(v) =>
              setSelectedGroupId(v === "all" ? undefined : v)
            }
          >
            <SelectTrigger aria-label="Category group" className="h-8 w-[140px] text-xs">
              <SelectValue placeholder="All Groups" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Groups</SelectItem>
              {categoryGroups.map((group) => (
                <SelectItem key={group.id} value={group.id}>
                  {group.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )
      }
    >
      <div className="min-h-[300px] flex flex-col justify-center">
        {isPaused ? (
          <p role="status" className="text-center text-sm text-muted-foreground">Waiting for a connection to load this report.</p>
        ) : breakdownError ? (
          <WidgetErrorState
            title="Unable to load breakdown"
            message={userErrorMessage(breakdownError, "The report could not be loaded. Try again.")}
            onRetry={() => void refetch()}
            className="border-none shadow-none"
          />
        ) : !breakdownData?.items.length ? (
          <div className="flex flex-col items-center justify-center text-muted-foreground py-12">
            <p className="text-sm">
              No data for this period. Try a different group or date range.
            </p>
          </div>
        ) : showPie && hasMissingGeometry ? (
          <p className="text-center text-sm text-muted-foreground">Amount unavailable</p>
        ) : showPie ? (
          <ChartContainer
            config={chartConfig}
            className="mx-auto w-full"
            style={{ height: 300 }}
          >
            <PieChart>
              <Pie
                data={pieData}
                dataKey="value"
                nameKey="id"
                innerRadius={chartType === "donut" ? 60 : 0}
                outerRadius={100}
                paddingAngle={2}
                strokeWidth={2}
              >
                {pieData.map((d) => (
                  <Cell key={d.id} fill={d.color} />
                ))}
              </Pie>
              <ChartTooltip
                content={
                  <ChartTooltipContent
                    nameKey="id"
                    labelKey="id"
                    formatter={(_value, _name, item) => formatBreakdownMoney(item.payload?.money)}
                  />
                }
              />
            </PieChart>
          </ChartContainer>
        ) : (
          <div className="space-y-4 py-2">
            {pieData.map((item) => (
              <div key={item.id} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2">
                    <div
                      className="w-2 h-2 rounded-full"
                      style={{ backgroundColor: item.color }}
                    />
                    <span className="font-medium">{item.label}</span>
                  </div>
                  <div className="flex items-center gap-2 font-mono">
                    <span className="[overflow-wrap:anywhere]">{formatBreakdownMoney(item.money)}</span>
                    {item.money && (
                      <span className="text-muted-foreground">
                        ({item.percent.toFixed(1)}%)
                      </span>
                    )}
                  </div>
                </div>
                {item.money && (
                  <Progress
                    value={item.percent}
                    className="h-1.5"
                    indicatorStyle={{ backgroundColor: item.color }}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </WidgetCard>
  );
}
