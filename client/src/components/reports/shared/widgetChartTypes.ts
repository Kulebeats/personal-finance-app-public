/**
 * WidgetCard chart types, with the icon and label shown for each in the
 * widget options menu. Split out of WidgetCard.tsx; WidgetCard re-exports
 * ChartType so existing importers are unchanged.
 */

import type React from "react";
import { BarChart3, LineChart, PieChart, AreaChart } from "lucide-react";

// ============================================================================
// TYPES
// ============================================================================

export type ChartType =
  | "bar"
  | "line"
  | "area"
  | "donut"
  | "pie"
  | "sankey"
  | "cards"
  | "progressBars"
  | "combo"
  | "stacked_bar"
  | "horizontal_bar"
  | "treemap";

// ============================================================================
// CHART TYPE ICONS
// ============================================================================

export const chartTypeIcons: Record<ChartType, React.ElementType> = {
  bar: BarChart3,
  line: LineChart,
  area: AreaChart,
  donut: PieChart,
  pie: PieChart,
  sankey: AreaChart,
  cards: BarChart3,
  progressBars: BarChart3,
  combo: AreaChart,
  stacked_bar: BarChart3,
  horizontal_bar: BarChart3,
  treemap: PieChart,
};

export const chartTypeLabels: Record<ChartType, string> = {
  bar: "Bar Chart",
  line: "Line Chart",
  area: "Area Chart",
  donut: "Donut Chart",
  pie: "Pie Chart",
  sankey: "Sankey Diagram",
  cards: "Summary Cards",
  progressBars: "Progress Bars",
  combo: "Combo Chart",
  stacked_bar: "Stacked Bar",
  horizontal_bar: "Horizontal Bar",
  treemap: "Treemap",
};
