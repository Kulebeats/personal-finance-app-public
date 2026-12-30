import { downloadProtectedResource } from "@/lib/protected-media";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { useState, useMemo, useEffect } from "react";
import { useCalendarYearMonth } from "@/lib/calendarZone";
import { useLocation } from "wouter";
import { Card } from "@/components/ui/card";
import Layout from "@/components/Layout";
import AnnualDashboard from "@/components/reports/AnnualDashboard";
import { WidgetGalleryModal } from "@/components/reports/WidgetGalleryModal";
import { WidgetOnboardingModal } from "@/components/reports/WidgetOnboardingModal";
import { AggregationLevel } from "@/components/reports/AggregationFilter";
import { useWidgetOnboarding } from "@/hooks/use-report-widget-preferences";
import { useDrillDown } from "@/hooks/use-drilldown";
import {
  getReportsExportDownloadUrl,
  requestReportExport,
  useCurrentYearRange,
} from "@/hooks/use-reports";
import { toast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { userErrorMessage } from "@/lib/errorCopy";
import { MerchantsFilters } from "@/features/reports/components/MerchantsFilters";

// Feature module imports
import {
  ReportHeader,
  SummaryCards,
  ExportHistory,
  MerchantsSection,
  ReportTab,
  useReportsData,
  useMerchantFilters,
} from "@/features/reports";
import { useActiveReportTabStatus } from "./Reports/useActiveReportTabStatus";
import { buildReportExportRequest } from "./Reports/buildReportExportRequest";
import { ReportChartCard } from "./Reports/ReportChartCard";
import { isCurrentExportOperation } from "@/features/reports/hooks/useReportExportHistory";

export default function Reports() {
  // Core state
  const [activeTab, setActiveTab] = useState<ReportTab>("annual");
  const [aggregation, setAggregation] = useState<AggregationLevel>("monthly");
  const [showExportHistory, setShowExportHistory] = useState(false);
  const [showCustomizeModal, setShowCustomizeModal] = useState(false);
  const [spendingGroupBy, setSpendingGroupBy] = useState<
    "categoryGroup" | "category" | "merchant"
  >("categoryGroup");
  const [location, setLocation] = useLocation();
  const { drillDown } = useDrillDown();

  // Widget onboarding
  const {
    hasCompletedSetup,
    completeOnboarding,
    isLoading: onboardingLoading,
    error: onboardingError,
    refetch: refetchOnboarding,
  } = useWidgetOnboarding();
  const [showOnboarding, setShowOnboarding] = useState(false);

  // Date range
  const { from, to, year } = useCurrentYearRange();
  const dateRange = useMemo(() => ({ from, to }), [from, to]);
  // Years around the household calendar's year, never the browser's (NEW-15).
  const { year: calendarYear } = useCalendarYearMonth();
  const availableYears = useMemo(
    () => Array.from({ length: 5 }, (_, i) => calendarYear - 3 + i),
    [calendarYear],
  );

  // Data hooks
  const reportsData = useReportsData({
    activeTab,
    dateRange,
    spendingGroupBy,
    showExportHistory,
  });

  const merchantData = useMerchantFilters({
    yearRange: dateRange,
    enabled: activeTab === "merchants",
  });

  // Effects
  useEffect(() => {
    if (!onboardingLoading && !onboardingError && hasCompletedSetup === false) setShowOnboarding(true);
    else setShowOnboarding(false);
  }, [hasCompletedSetup, onboardingLoading, onboardingError]);

  // Last-updated timestamp plus the active tab's query error/refetch (P7b-1)
  const { lastUpdated, activeTabError, activeTabRefetch } =
    useActiveReportTabStatus(activeTab, reportsData);
  const showCashflowTotals = activeTab !== "annual" && activeTab !== "merchants";
  const cashflowTotalsError = reportsData.isLoading.totals ? null : reportsData.error.cashflow;

  // Handlers
  const handleYearChange = (newYear: string) => {
    const params = new URLSearchParams(window.location.search);
    params.set("year", newYear);
    setLocation(`${location}?${params.toString()}`);
  };

  const exportDisabled = activeTab === "merchants" && !merchantData.merchantBreakdownAvailable;
  const merchantStatus = merchantData.merchantBreakdownStatus ?? "ready";
  const handleExport = async () => {
    if (exportDisabled || (activeTab === "merchants" && merchantData.canExportCurrentView?.() === false)) return;
    const operation = captureOperationLifetime();
    const { reportType, payload } = buildReportExportRequest({
      activeTab,
      from,
      to,
      spendingGroupBy,
      merchantData,
    });
    try {
      const exportId = await requestReportExport({
        reportType,
        format: "csv",
        ...payload,
      });
      if (!isCurrentExportOperation(operation)) return;
      void reportsData.refreshExportHistory(operation).catch(() => { /* The history card reports list failures. */ });
      await downloadProtectedResource(getReportsExportDownloadUrl(exportId), undefined, operation);
    } catch (error) {
      if (!isCurrentExportOperation(operation)) return;
      toast({
        title: "Export Failed",
        description: userErrorMessage(error, "The report could not be exported. Try again."),
        variant: "destructive",
      });
    }
  };

  return (
    <Layout>
      <WidgetOnboardingModal
        open={showOnboarding}
        onOpenChange={setShowOnboarding}
        onComplete={completeOnboarding}
      />
      <div className="space-y-6">
        {(onboardingError || (!onboardingLoading && hasCompletedSetup === undefined)) && <div>
          <p role="alert">Dashboard preferences could not be loaded. {onboardingError ? userErrorMessage(onboardingError, "Try again in a moment.") : "Setup status is unavailable. Please retry."}</p>
          <Button variant="outline" onClick={() => { void refetchOnboarding(); }}>Retry Loading Preferences</Button>
        </div>}
        <ReportHeader
          activeTab={activeTab}
          onTabChange={setActiveTab}
          year={year}
          onYearChange={handleYearChange}
          availableYears={availableYears}
          aggregation={aggregation}
          onAggregationChange={setAggregation}
          onExport={handleExport}
          exportDisabled={exportDisabled}
          showExportHistory={showExportHistory}
          onToggleExportHistory={() => setShowExportHistory((p) => !p)}
          onOpenCustomize={
            activeTab === "annual"
              ? () => setShowCustomizeModal(true)
              : undefined
          }
          lastUpdated={lastUpdated}
        />

        <WidgetGalleryModal
          open={showCustomizeModal}
          onOpenChange={setShowCustomizeModal}
        />

        {showExportHistory && (
          <ExportHistory
            exports={reportsData.exportHistory?.exports}
            isLoading={reportsData.isLoading.exportHistory}
            isPaused={reportsData.exportHistoryPaused}
            onRetry={reportsData.refetch.exportHistory}
            canDownload={reportsData.canDownloadExport}
            onClose={() => setShowExportHistory(false)}
          />
        )}

        {showCashflowTotals && !cashflowTotalsError && (
          <SummaryCards totals={reportsData.totals} />
        )}
        {/* The Income chart already retries this same query. */}
        {showCashflowTotals && cashflowTotalsError && activeTab !== "income" && (
          <WidgetErrorState
            title="Unable to load cash flow totals"
            message={userErrorMessage(cashflowTotalsError, "The cash flow totals could not be loaded.")}
            onRetry={() => { void reportsData.refetch.cashflow(); }}
          />
        )}

        {activeTab === "annual" ? (
          <AnnualDashboard aggregation={aggregation} />
        ) : activeTab === "merchants" ? (
          <Card className="p-6 shadow-sm min-h-[600px] flex flex-col">
            {merchantStatus !== "ready" ? (
              <div className="space-y-4">
                <MerchantsFilters filters={merchantData.filters} />
                {merchantStatus === "error" ? (
                  <WidgetErrorState
                    title="Unable to load merchant spending"
                    message="Merchant spending could not be loaded for this range."
                    onRetry={merchantData.retryMerchantBreakdown}
                    className="border-none shadow-none"
                  />
                ) : (
                  <p role="status" className="text-sm text-muted-foreground">
                    {merchantStatus === "paused"
                      ? "Waiting for a connection to load merchant spending."
                      : "Loading merchant spending…"}
                  </p>
                )}
              </div>
            ) : <MerchantsSection
              items={merchantData.items}
              categoryItems={merchantData.categoryItems}
              trendData={merchantData.trendData}
              total={merchantData.total}
              categoryTotal={merchantData.categoryTotal}
              selectedMerchantId={merchantData.selectedMerchantId}
              selectedMerchantLabel={merchantData.selectedMerchantLabel}
              noMerchantSelected={merchantData.noMerchantSelected}
              onMerchantSelect={merchantData.onMerchantSelect}
              isLoading={merchantData.isLoading}
              isCategoryLoading={merchantData.isCategoryLoading}
              isTrendLoading={merchantData.isTrendLoading}
              categoryRead={merchantData.categoryRead}
              trendRead={merchantData.trendRead}
              currency={reportsData.currency}
              filters={merchantData.filters}
            />}
          </Card>
        ) : (
          <ReportChartCard
            key={`${dateRange.from}/${dateRange.to}`}
            activeTab={activeTab}
            reportsData={reportsData}
            spendingGroupBy={spendingGroupBy}
            dateRange={dateRange}
            drillDown={drillDown}
            activeTabError={activeTabError}
            activeTabRefetch={activeTabRefetch}
          />
        )}
      </div>
    </Layout>
  );
}
