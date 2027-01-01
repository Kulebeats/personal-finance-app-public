import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { usePortfolioSummary } from "@/hooks/useInvestments";
import { useFormatters } from "@/contexts/SettingsContext";
import { TrendingUp, TrendingDown, Briefcase } from "lucide-react";
import { Link } from "wouter";
import { Skeleton } from "@/components/ui/skeleton";
import { WidgetErrorState } from "./WidgetErrorState";
import { isZero, moneyValueToDecimal } from "@/lib/money";
import { formatCurrency } from "@/lib/format";
import type { MoneyDto } from "@shared/money";

export default function InvestmentSummaryWidget() {
  const { data: summary, isLoading, isError, refetch } = usePortfolioSummary();
  const { numberFormat } = useFormatters();

  if (isLoading) {
    return (
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium">
            Investment Portfolio
          </CardTitle>
          <Briefcase className="h-4 w-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <Skeleton className="h-8 w-[100px] mb-2" />
          <Skeleton className="h-4 w-[140px]" />
        </CardContent>
      </Card>
    );
  }

  if (isError || !summary || !Number.isSafeInteger(summary.holdingsCount) || summary.holdingsCount < 0) {
    return (
      <WidgetErrorState
        title="Unable to load investments"
        message="We couldn't fetch your portfolio summary."
        onRetry={() => { void refetch({ cancelRefetch: false }); }}
        className="h-full"
      />
    );
  }

  const { holdingsCount, totalValue, totalCostBasis, totalGainLoss, totalGainLossPercent } = summary;
  if (holdingsCount === 0) {
    return (
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium">
            Investment Portfolio
          </CardTitle>
          <Briefcase className="h-4 w-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <div className="text-sm text-muted-foreground">
            No holdings
          </div>
          <Link
            href="/investments"
            className="text-xs text-primary hover:underline mt-2 inline-flex items-center max-md:min-h-11"
          >
            Start Investing
          </Link>
        </CardContent>
      </Card>
    );
  }

  const formatMoney = ({ amount, currency }: MoneyDto) =>
    formatCurrency(amount as `${number}`, currency, numberFormat);
  const gain = totalCostBasis != null && totalGainLoss != null
    ? { value: totalGainLoss, percent: isZero(totalCostBasis) ? null : totalGainLossPercent }
    : null;
  const direction = gain ? moneyValueToDecimal(gain.value).comparedTo(0) : 0;
  const trendColor = direction > 0 ? "text-green-500 dark:text-green-400"
    : direction < 0 ? "text-red-500 dark:text-red-400" : "";
  const TrendIcon = direction > 0 ? TrendingUp : TrendingDown;
  const percentFormat = new Intl.NumberFormat(numberFormat === "EU" ? "de-DE" : "en-US", {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });

  return (
    <Link href="/investments">
      <Card className="hover:bg-accent/5 transition-colors cursor-pointer">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium">
            Investment Portfolio
          </CardTitle>
          <Briefcase className="h-4 w-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground">Current holdings value</p>
          <div className="text-2xl font-bold">
            {formatMoney(totalValue)}
          </div>
          <p className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            {gain ? (
              <>
                <span>Gain/loss vs. cost basis</span>
                <span className={`flex items-center gap-1 ${trendColor}`}>
                  {direction !== 0 && <TrendIcon className="h-3 w-3" aria-hidden="true" />}
                  <span>{`${direction > 0 ? "+" : ""}${formatMoney(gain.value)}`}</span>
                  {gain.percent != null && <span>{`(${percentFormat.format(gain.percent)}%)`}</span>}
                </span>
              </>
            ) : "Gain/loss unavailable"}
          </p>
          <div className="mt-3 text-xs text-muted-foreground">
            {holdingsCount} {holdingsCount === 1 ? "holding" : "holdings"}
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}
