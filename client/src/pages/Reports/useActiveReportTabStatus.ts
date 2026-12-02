import { useMemo } from "react";
import type { ReportTab, useReportsData } from "@/features/reports";

type ReportsData = ReturnType<typeof useReportsData>;

/**
 * Per-tab status for the Reports page: the active tab's last-updated
 * timestamp, query error and refetch. Extracted unchanged from Reports.tsx.
 */
export function useActiveReportTabStatus(
  activeTab: ReportTab,
  reportsData: ReportsData,
) {
  // Derive last updated timestamp
  const lastUpdated = useMemo(() => {
    switch (activeTab) {
      case "cash-flow":
        return reportsData.sankeyData?.generatedAt;
      case "spending":
        return reportsData.spendingData?.generatedAt;
      case "net-worth":
        return reportsData.netWorthData?.generatedAt;
      case "savings":
        return reportsData.savingsData?.generatedAt;
      case "income":
        return reportsData.cashflowData?.generatedAt;
      default:
        // Fallback for types that share cashflow data
        return reportsData.cashflowData?.generatedAt;
    }
  }, [activeTab, reportsData]);

  // FIX P7b-1: report queries failing used to render a blank chart with no
  // visible error and no retry - the user couldn't tell "broken" from
  // "no data yet". Derive the active tab's query error/refetch (mirrors the
  // lastUpdated switch above) so the page Card can show a real error state.
  const activeTabError = useMemo(() => {
    switch (activeTab) {
      case "cash-flow":
        return reportsData.error.sankey;
      case "spending":
        return reportsData.error.spending;
      case "net-worth":
        return reportsData.error.netWorth;
      case "savings":
        return reportsData.error.savings;
      case "income":
        return reportsData.error.cashflow;
      default:
        return null;
    }
  }, [activeTab, reportsData]);

  const activeTabRefetch = useMemo(() => {
    switch (activeTab) {
      case "cash-flow":
        return reportsData.refetch.sankey;
      case "spending":
        return reportsData.refetch.spending;
      case "net-worth":
        return reportsData.refetch.netWorth;
      case "savings":
        return reportsData.refetch.savings;
      case "income":
        return reportsData.refetch.cashflow;
      default:
        return undefined;
    }
  }, [activeTab, reportsData]);

  return { lastUpdated, activeTabError, activeTabRefetch };
}
