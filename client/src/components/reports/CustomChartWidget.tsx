import { useMemo, useState } from "react";
import type { CustomChartConfig } from "@shared/reports";
import { useCustomChartData } from "./useCustomChartData";
import { WidgetCard, WidgetEmptyState } from "./shared/WidgetCard";
import { useHouseholdMoneyFormat } from "./shared/useHouseholdMoneyFormat";
import { ChartTypeSwitcher, ChartType } from "./shared/ChartTypeSwitcher";
import { ComboChart } from "./shared/ComboChart";
import { StackedBarChart } from "./shared/StackedBarChart";
import { CustomBarChart } from "./CustomChartWidget/components/CustomBarChart";
import { CustomLineAreaChart } from "./CustomChartWidget/components/CustomLineAreaChart";
import { CustomPieChart } from "./CustomChartWidget/components/CustomPieChart";

// Chart data point returned from API
interface ChartDatum {
  label: string;
  primary: number;
  secondary?: number;
  [key: string]: string | number | undefined;
}

const RATE_CHART_TYPES: ChartType[] = ["bar", "horizontal_bar", "line", "area", "pie"];
const AMOUNT_CHART_TYPES: ChartType[] = [...RATE_CHART_TYPES, "combo", "stacked_bar"];
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2 });

interface CustomChartWidgetProps {
  config: CustomChartConfig;
  onEdit?: () => void;
  onDelete?: () => void;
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

  const { query: { data, isLoading, error }, supportedMetric, groupBy, secondaryMetric } = useCustomChartData(config);
  const isSavingsRate = config.primaryMetric === "savingsRate";
  const allowedTypes = isSavingsRate ? RATE_CHART_TYPES : AMOUNT_CHART_TYPES;
  const activeChartType = allowedTypes.includes(selectedChartType) ? selectedChartType : "line";
  const formatCurrency = useHouseholdMoneyFormat();
  const formatValue = (value: number) => isSavingsRate ? percent.format(value / 100) : formatCurrency(value);
  const chartData = data?.data ?? [];
  const isEmpty = !isLoading && chartData.length === 0;

  const renderChart = () => {
    if (activeChartType === "bar" || activeChartType === "horizontal_bar") {
      return (
        <CustomBarChart
          chartData={chartData}
          activeChartType={activeChartType}
          primaryMetric={config.primaryMetric}
          secondaryMetric={secondaryMetric}
          formatValue={formatValue}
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
        />
      );
    }

    if (activeChartType === "pie") {
      return <CustomPieChart chartData={chartData} formatValue={formatValue} />;
    }

    if (activeChartType === "combo") {
      const comboData = chartData.map((d: ChartDatum) => ({
        label: d.label,
        primary: d.primary,
        secondary: d.secondary,
      }));
      return (
        <ComboChart
          data={comboData}
          primaryKey={config.primaryMetric}
          secondaryKey={secondaryMetric}
          showAverage={true}
        />
      );
    }

    if (activeChartType === "stacked_bar") {
      const keys = secondaryMetric
        ? [config.primaryMetric, secondaryMetric]
        : [config.primaryMetric];
      const stackedData = chartData.map((d: ChartDatum) => ({
        label: d.label,
        [config.primaryMetric]: d.primary,
        ...(secondaryMetric
          ? { [secondaryMetric]: d.secondary || 0 }
          : {}),
      }));
      return <StackedBarChart data={stackedData} keys={keys} />;
    }

    return null;
  };

  return (
    <WidgetCard
      title={config.name || "Custom Chart"}
      description={config.groupBy && config.groupBy !== "none" && !groupBy ? "Saved grouping is unavailable. Showing a time series." : `Analysis of ${config.primaryMetric}`}
      isLoading={isLoading}
      error={error}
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
      ) : isEmpty ? (
        <WidgetEmptyState
          title="No data for this chart"
          description="Try adjusting metrics, groupings, or the date range"
        />
      ) : (
        <div className="h-[300px] w-full">{renderChart()}</div>
      )}
    </WidgetCard>
  );
}
