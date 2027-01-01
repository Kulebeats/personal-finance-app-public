import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import type { CustomChartConfig, ReportsCustomResponse } from "@shared/reports";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { useHousehold } from "@/hooks/use-settings";
import { formatCurrency } from "@/lib/money";
import { formatBreakdownMoney, readBreakdownMoney } from "./breakdownMoney";
import { CustomChartComparison, isSelectedDay, type ComparisonBalance } from "./CustomChartComparison";
import { customChartMoney, type ChartTooltipFormatter, type CustomChartDatum } from "./customChartMoney";
import { useCustomChartData } from "./useCustomChartData";
import { WidgetCard, WidgetEmptyState } from "./shared/WidgetCard";
import { ChartTypeSwitcher, ChartType } from "./shared/ChartTypeSwitcher";
import { ComboChart } from "./shared/ComboChart";
import { StackedBarChart } from "./shared/StackedBarChart";
import { CustomBarChart } from "./CustomChartWidget/components/CustomBarChart";
import { CustomLineAreaChart } from "./CustomChartWidget/components/CustomLineAreaChart";
import { CustomPieChart } from "./CustomChartWidget/components/CustomPieChart";

const RATE_CHART_TYPES: ChartType[] = ["bar", "horizontal_bar", "line", "area", "pie"];
const AMOUNT_CHART_TYPES: ChartType[] = [...RATE_CHART_TYPES, "combo", "stacked_bar"];
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2 });
const netWorthDate = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });
const tooltipLabelFormatter: ComponentProps<typeof ComboChart>["tooltipLabelFormatter"] =
  (_label, payload) => payload[0]?.payload?.label;
const amountMetricLabels: Record<string, string> = {
  income: "income",
  expenses: "expenses",
  netSavings: "net savings",
  savings: "net savings",
  netWorth: "net worth",
};

interface CustomChartWidgetProps {
  config: CustomChartConfig;
  onEdit?: () => void;
  onDelete?: () => void;
}

function CustomNetWorth({ report, currency, year, renderPlot, renderComparison }: {
  report: ReportsCustomResponse;
  currency: string | undefined;
  year: number;
  renderPlot: (data: ReportsCustomResponse["data"]) => ReactNode;
  renderComparison: (balance?: ComparisonBalance) => ReactNode;
}) {
  const metadata = report.netWorth;
  const unavailable = <WidgetEmptyState title="Net worth unavailable" />;
  if (metadata?.status === "not_recorded") {
    return metadata.asOf === null && metadata.value === null && metadata.change === null
      ? <WidgetEmptyState title="No net worth history" />
      : unavailable;
  }
  if (metadata?.status !== "recorded" && metadata?.status !== "live") return unavailable;

  const { asOf, change, status } = metadata;
  const value = readBreakdownMoney(metadata.value, currency);
  if (!value || !isSelectedDay(asOf, year)) return unavailable;

  if (status === "recorded") {
    const latest = report.data.at(-1)?.primary;
    if (!Number.isFinite(latest) || latest !== Number(value.amount)) return unavailable;
    if (change !== null && (!isSelectedDay(change?.from, year) || change.from >= asOf
        || !readBreakdownMoney(change.amount, currency))) return unavailable;
  } else if (change !== null) {
    return unavailable;
  }

  return (
    <>
      <div className="mb-2">
        <p className="text-lg font-semibold">{formatBreakdownMoney(value)}</p>
        <p className="text-sm text-muted-foreground">
          {status === "live" ? "Live as of" : "As of"}{" "}
          <time dateTime={asOf}>{netWorthDate.format(new Date(asOf))}</time>
        </p>
      </div>
      {renderComparison(status === "recorded" ? { asOf, value } : undefined)}
      {status === "recorded" && renderPlot(report.data)}
    </>
  );
}

export default function CustomChartWidget({
  config,
  onEdit,
  onDelete,
}: CustomChartWidgetProps) {
  const [selectedChartType, setActiveChartType] = useState<ChartType>(
    (config.chartType as ChartType) || "bar"
  );

  // Sync chart type when config changes (important for Live Preview)
  useMemo(() => {
    if (config.chartType) {
      setActiveChartType(config.chartType as ChartType);
    }
  }, [config.chartType]);

  const { query, supportedMetric, groupBy, secondaryMetric, year } = useCustomChartData(config);
  const paused = query.fetchStatus === "paused";
  const isSavingsRate = config.primaryMetric === "savingsRate";
  const allowedTypes = isSavingsRate ? RATE_CHART_TYPES : AMOUNT_CHART_TYPES;
  const activeChartType = allowedTypes.includes(selectedChartType) ? selectedChartType : "line";
  const { data: household } = useHousehold();
  const currency = household?.household?.currency ?? undefined;
  const formatValue = (value: number) => isSavingsRate ? percent.format(value / 100) : formatCurrency(value, currency ?? "");
  const report = query.data;
  const chartData = report && Array.isArray(report.data) ? report.data : undefined;
  const moneyDisplay = report && chartData && !isSavingsRate ? customChartMoney(report, currency, formatValue) : undefined;
  const seriesLabels = { primary: config.primaryMetric, secondary: secondaryMetric ?? "Secondary" };
  const showTooltipMetric = activeChartType === "line" || activeChartType === "area"
    || (secondaryMetric && activeChartType !== "pie");
  const tooltipFormatter: ChartTooltipFormatter | undefined = moneyDisplay ? (value, _name, item) => {
    const series = item.dataKey === "value" ? "primary" : item.dataKey;
    if (series !== "primary" && series !== "secondary") return "Amount unavailable";
    const amount = moneyDisplay.point(value, series, item.payload) ?? "Amount unavailable";
    const label = seriesLabels[series];
    return showTooltipMetric && label ? `${label}: ${amount}` : amount;
  } : undefined;
  const showAverage = config.showAverage === true;
  const totals = query.data?.totals;
  const average = isSavingsRate ? totals?.primary : totals?.average;
  const averageNumber = showAverage && typeof average === "number" && Number.isFinite(average) ? average : undefined;
  const averageText = averageNumber === undefined ? null
    : moneyDisplay ? moneyDisplay.average(averageNumber) : formatValue(averageNumber);
  const referenceValue = averageText === null ? undefined : averageNumber;
  const averageLabel = isSavingsRate ? "Overall savings rate" : "Average";
  const metricLabel = isSavingsRate ? "savings rate" : amountMetricLabels[config.primaryMetric] ?? config.primaryMetric;

  const renderComparison = (balance?: ComparisonBalance) => config.showComparison === true && report && (
    <CustomChartComparison comparison={report.comparison} metric={config.primaryMetric} metricLabel={metricLabel}
      groupBy={groupBy} year={year} currency={currency} currentTotal={report.totals?.primary}
      currentExactTotal={report.money === undefined ? undefined : report.money?.totals?.primary ?? null} balance={balance} />
  );

  const renderChart = (chartData: CustomChartDatum[]) => {
    if (activeChartType === "bar" || activeChartType === "horizontal_bar") {
      return (
        <CustomBarChart
          chartData={chartData}
          activeChartType={activeChartType}
          primaryMetric={config.primaryMetric}
          secondaryMetric={secondaryMetric}
          formatValue={formatValue}
          tooltipFormatter={tooltipFormatter}
          referenceValue={referenceValue}
        />
      );
    }

    if (activeChartType === "line" || activeChartType === "area") {
      return (
        <CustomLineAreaChart
          chartData={chartData}
          activeChartType={activeChartType}
          primaryMetric={config.primaryMetric}
          secondaryMetric={secondaryMetric}
          formatValue={formatValue}
          tooltipFormatter={tooltipFormatter}
          referenceValue={referenceValue}
        />
      );
    }

    if (activeChartType === "pie") {
      return <CustomPieChart chartData={chartData} formatValue={formatValue} tooltipFormatter={tooltipFormatter} />;
    }

    if (activeChartType === "combo") {
      return (
        <ComboChart
          data={chartData}
          primaryKey="primary"
          secondaryKey={secondaryMetric ? "secondary" : undefined}
          seriesLabels={seriesLabels}
          showAverage={showAverage}
          averageValue={referenceValue ?? null}
          formatValue={formatValue}
          tooltipFormatter={tooltipFormatter}
          tooltipLabelFormatter={tooltipLabelFormatter}
        />
      );
    }

    if (activeChartType === "stacked_bar") {
      const stackedData = chartData.map((d) => ({
        label: d.label,
        primary: d.primary,
        ...(secondaryMetric ? { secondary: d.secondary ?? 0 } : {}),
        ...(d.reportRowIndex !== undefined ? { reportRowIndex: d.reportRowIndex } : {}),
      }));
      return (
        <StackedBarChart data={stackedData} keys={secondaryMetric ? ["primary", "secondary"] : ["primary"]}
          seriesLabels={seriesLabels} formatValue={formatValue} tooltipFormatter={tooltipFormatter}
          tooltipLabelFormatter={tooltipLabelFormatter} referenceValue={referenceValue} />
      );
    }

    return null;
  };

  const renderPlot = (chartData: ReportsCustomResponse["data"]) => (
    <>
      {showAverage && (
        <p className="mb-2 text-sm text-muted-foreground">
          {averageText === null ? `${averageLabel} unavailable` : (
            <>
              {averageLabel}
              {secondaryMetric && ` (${metricLabel})`}{" "}
              <span className="font-medium text-foreground">{averageText}</span>
            </>
          )}
        </p>
      )}
      <div className="h-[300px] w-full">{renderChart(moneyDisplay?.data ?? chartData)}</div>
    </>
  );

  return (
    <WidgetCard
      title={config.name || "Custom Chart"}
      description={config.groupBy && config.groupBy !== "none" && !groupBy ? "Saved grouping is unavailable. Showing a time series." : `Analysis of ${config.primaryMetric}`}
      isLoading={supportedMetric && !paused && query.isLoading}
      onSettings={onEdit}
      action={
        <ChartTypeSwitcher
          value={activeChartType}
          onChange={setActiveChartType}
          allowedTypes={allowedTypes}
        />
      }
    >
      {!supportedMetric ? (
        <WidgetEmptyState title="Metric unavailable" description="Edit this chart to select an available metric." />
      ) : paused ? (
        <p role="status" className="p-4 text-center text-sm text-muted-foreground">Waiting for a connection to load this custom chart.</p>
      ) : query.error || !report || !chartData ? (
        <WidgetErrorState
          title="Unable to load custom chart"
          onRetry={() => { void query.refetch(); }}
        />
      ) : config.primaryMetric === "netWorth" ? (
        <CustomNetWorth report={report} currency={currency} year={year} renderPlot={renderPlot} renderComparison={renderComparison} />
      ) : chartData.length === 0 ? (
        <>
          {groupBy && renderComparison()}
          <WidgetEmptyState
            title="No data for this chart"
            description="Try adjusting metrics, groupings, or the date range"
          />
        </>
      ) : (
        <>{renderComparison()}{renderPlot(chartData)}</>
      )}
    </WidgetCard>
  );
}
