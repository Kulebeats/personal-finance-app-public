import type { ReportTab, useMerchantFilters } from "@/features/reports";

type MerchantData = ReturnType<typeof useMerchantFilters>;

export type ReportExportType =
  | "spending"
  | "cashflow"
  | "networth"
  | "transactions";

interface ReportExportInput {
  activeTab: ReportTab;
  from: string;
  to: string;
  spendingGroupBy: "categoryGroup" | "category" | "merchant";
  merchantData: MerchantData;
}

/**
 * Map the active Reports tab to the CSV export request (report type plus
 * query payload). Merchant rows follow the table's filtered, sorted view.
 */
export function buildReportExportRequest({
  activeTab,
  from,
  to,
  spendingGroupBy,
  merchantData,
}: ReportExportInput): {
  reportType: ReportExportType;
  payload: Record<string, string | string[]>;
} {
  let reportType: ReportExportType = "cashflow";
  let payload: Record<string, string | string[]> = {};
  if (activeTab === "annual") {
    reportType = "cashflow";
    payload = { startDate: from, endDate: to, interval: "month" };
  } else if (activeTab === "cash-flow") {
    reportType = "cashflow";
    payload = { startDate: from, endDate: to, interval: "month" };
  } else if (activeTab === "spending") {
    reportType = "spending";
    payload = {
      startDate: from,
      endDate: to,
      groupBy: spendingGroupBy,
      limit: "10",
    };
  } else if (activeTab === "merchants") {
    reportType = "spending";
    payload = {
      startDate: merchantData.dateRange.from,
      endDate: merchantData.dateRange.to,
      groupBy: "merchant",
      limit: String(merchantData.filters.limit),
      merchantViewIds: merchantData.items.map((item) => item.id),
    };
    if (merchantData.usesFilteredTotal) payload.merchantViewPercentBase = "selected";
  } else if (activeTab === "income") {
    reportType = "cashflow";
    payload = { startDate: from, endDate: to, interval: "month" };
  } else if (activeTab === "net-worth") {
    reportType = "networth";
    payload = { startDate: from, endDate: to, interval: "month" };
  } else if (activeTab === "savings") {
    reportType = "cashflow";
    payload = { startDate: from, endDate: to, interval: "month" };
  }
  return { reportType, payload };
}
