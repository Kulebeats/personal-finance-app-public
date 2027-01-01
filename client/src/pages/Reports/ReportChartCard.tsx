import { Suspense, lazy, useEffect, useState } from "react";
import { Card } from "@/components/ui/card";
import { Loader2 } from "lucide-react";
import { userErrorMessage } from "@/lib/errorCopy";
import { cn } from "@/lib/utils";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { useSettings } from "@/contexts/SettingsContext";
import type { useDrillDown } from "@/hooks/use-drilldown";
import { useReportsNetWorth } from "@/hooks/use-reports";
import {
  SpendingSection,
  CashFlowDrilldownPanel,
  IncomeSection,
  NetWorthSection,
  SavingsSection,
  spendingItemToDrillDownFilters,
  type ReportTab,
  type useReportsData,
} from "@/features/reports";
import type { useActiveReportTabStatus } from "./useActiveReportTabStatus";

// CashFlowSection renders the heavy nivo Sankey diagram and is only shown on
// the cash-flow tab, so it is lazy-loaded to keep nivo out of the Reports
// page's initial chunk.
const CashFlowSection = lazy(() =>
  import("@/features/reports/components/CashFlowSection").then((m) => ({
    default: m.CashFlowSection,
  })),
);

type TabStatus = ReturnType<typeof useActiveReportTabStatus>;

interface ReportChartCardProps {
  activeTab: ReportTab;
  reportsData: ReturnType<typeof useReportsData>;
  spendingGroupBy: "categoryGroup" | "category" | "merchant";
  dateRange: { from: string; to: string };
  drillDown: ReturnType<typeof useDrillDown>["drillDown"];
  activeTabError: TabStatus["activeTabError"];
  activeTabRefetch: TabStatus["activeTabRefetch"];
}

function ReportNetWorth({ dateRange, reportsData, activeTabRefetch }: Pick<
  ReportChartCardProps, "dateRange" | "reportsData" | "activeTabRefetch"
>) {
  const range = { ...dateRange, interval: "month" } as const;
  const { numberFormat } = useSettings();
  // Observe the existing request status without enabling a second read.
  const { fetchStatus } = useReportsNetWorth(range, { enabled: false });
  return <NetWorthSection
    report={reportsData.netWorthData}
    range={range}
    numberFormat={numberFormat}
    isLoading={reportsData.isLoading.netWorth || fetchStatus === "fetching"}
    isPaused={fetchStatus === "paused"}
    onRetry={() => { void activeTabRefetch?.(); }}
  />;
}

/** Chart card for the Reports tabs other than annual and merchants. */
export function ReportChartCard({
  activeTab,
  reportsData,
  spendingGroupBy,
  dateRange,
  drillDown,
  activeTabError,
  activeTabRefetch,
}: ReportChartCardProps) {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const graph = reportsData.sankeyData?.sankey;
  const selectedNode = graph?.nodes.find((node) => node.id === selectedNodeId);
  useEffect(() => {
    if (graph && selectedNodeId && !selectedNode) setSelectedNodeId(null);
  }, [graph, selectedNode, selectedNodeId]);

  return (
    <Card className="p-6 shadow-sm min-h-[600px] flex flex-col">
      {activeTabError ? (
        // FIX P7b-1: a failed report query used to leave this Card
        // blank with no indication anything went wrong. Reuse the same
        // WidgetErrorState pattern already shared across every
        // dashboard widget, with a real retry that refetches the
        // failed query for the active tab.
        <div className="flex-1 flex items-center justify-center">
          <WidgetErrorState
            title="Failed to load report"
            message={userErrorMessage(activeTabError, "Something went wrong loading this report.")}
            onRetry={() => {
              void activeTabRefetch?.();
            }}
            className="w-full max-w-md border-none shadow-none"
          />
        </div>
      ) : (
        <>
          <div
            className={cn(
              "w-full min-h-0 transition-all",
              selectedNode ? "h-[300px]" : "flex-1",
            )}
          >
            {activeTab === "cash-flow" && (
              <Suspense
                fallback={
                  <output
                    className="flex items-center justify-center h-full"
                    aria-live="polite"
                    aria-label="Loading cash flow diagram"
                  >
                    <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
                  </output>
                }
              >
                <CashFlowSection
                  data={reportsData.sankeyData ?? null}
                  isLoading={reportsData.isLoading.sankey}
                  onNodeClick={(n) => {
                    // Type guard: only nodes (not links) have an 'id' property
                    if ("id" in n) setSelectedNodeId(n.id);
                  }}
                />
              </Suspense>
            )}
            {activeTab === "spending" && (
              <SpendingSection
                data={reportsData.pieData}
                isLoading={reportsData.isLoading.spending}
                onClick={(entry) => {
                  const filters = spendingItemToDrillDownFilters(
                    spendingGroupBy,
                    entry.id,
                  );
                  if (filters) drillDown({ ...filters, ...dateRange });
                }}
              />
            )}
            {activeTab === "income" && (
              <IncomeSection
                data={reportsData.barData}
                isLoading={reportsData.isLoading.cashflow}
                onSegmentClick={(type) =>
                  drillDown({ type, ...dateRange })
                }
              />
            )}
            {activeTab === "net-worth" && (
              <ReportNetWorth dateRange={dateRange} reportsData={reportsData} activeTabRefetch={activeTabRefetch} />
            )}
            {activeTab === "savings" && (
              <SavingsSection
                data={reportsData.savingsRateData}
                isLoading={reportsData.isLoading.savings}
              />
            )}
          </div>

          {activeTab === "cash-flow" && (
            <CashFlowDrilldownPanel
              node={selectedNode ? { ...selectedNode, label: selectedNode.label ?? selectedNode.id } : null}
              dateRange={dateRange}
              onClear={() => setSelectedNodeId(null)}
            />
          )}
        </>
      )}
    </Card>
  );
}
