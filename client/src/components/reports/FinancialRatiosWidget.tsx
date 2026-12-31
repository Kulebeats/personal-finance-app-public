/**
 * FinancialRatiosWidget - Core widget showing key financial health metrics
 *
 * Displays DTI, Emergency Fund, Liquidity Ratio, and Burn Rate with status indicators
 */

import { useId, type ElementType } from "react";
import Decimal from "decimal.js";
import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import { WidgetCard, WidgetEmptyState } from "./shared/WidgetCard";
import {
  useReportsFinancialRatios,
  useCurrentYearRange,
} from "@/hooks/use-reports";
import { cn } from "@/lib/utils";
import {
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  CheckCircle2,
  DollarSign,
  Wallet,
  PiggyBank,
  Clock,
} from "lucide-react";

const ratioGrades = {
  good: { Icon: CheckCircle2, label: "Good", color: "text-emerald-500" },
  warning: { Icon: AlertTriangle, label: "Warning", color: "text-amber-500" },
  bad: { Icon: TrendingDown, label: "Bad", color: "text-red-500" },
};

type RatioStatus = keyof typeof ratioGrades;
type RatioMetric = { value: number; months?: number; status: RatioStatus };
type RatioReading = { value: number | null; status?: RatioStatus };

function isReportMoney(money: MoneyDto | undefined, currency: string): money is MoneyDto {
  return !!money && money.currency === currency &&
    typeof money.amount === "string" && /^-?\d+(?:\.\d{1,2})?$/.test(money.amount);
}

function readRatio(
  ratio: RatioMetric | undefined,
  numerator: MoneyDto | undefined,
  denominator: MoneyDto | undefined,
  currency: unknown,
  field: "value" | "months" = "value",
): RatioReading {
  const value = ratio?.[field];
  if (
    typeof value !== "number" || !Number.isFinite(value) || !Number.isFinite(ratio?.value) ||
    !isCurrencyCode(currency) || !isReportMoney(numerator, currency) || !isReportMoney(denominator, currency) ||
    !new Decimal(denominator.amount).gt(0)
  ) return { value: null };

  // Keep the server's metric because its MoneyDto inputs have already been rounded.
  const status = ratio?.status;
  const grade = status === "good" || status === "warning" || status === "bad" ? status : undefined;
  return { value, status: grade };
}

function RatioCard({
  title,
  value,
  unit,
  description,
  status,
  icon: Icon,
}: RatioReading & {
  title: string;
  unit: string;
  description?: string;
  icon: ElementType;
}) {
  const titleId = useId();
  const grade = value !== null && status ? ratioGrades[status] : undefined;
  const displayedValue = value === null
    ? "Unavailable"
    : `${new Decimal(value).toFixed(1, Decimal.ROUND_HALF_UP)}${unit}`;

  return (
    <div role="group" aria-labelledby={titleId} className="flex items-start gap-3 p-3 rounded-lg bg-muted/50">
      <div className="shrink-0 p-2 rounded-lg bg-primary/10">
        <Icon className="h-5 w-5 text-primary" aria-hidden="true" />
      </div>
      <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">
        <div className="flex items-center justify-between gap-2">
          <span id={titleId} className="text-xs text-muted-foreground">{title}</span>
          {grade && (
            <span role="img" aria-label={grade.label} className="shrink-0">
              <grade.Icon className={cn("h-4 w-4", grade.color)} aria-hidden="true" />
            </span>
          )}
        </div>
        <p className={cn("text-lg font-semibold", grade?.color)}>
          {displayedValue}
        </p>
        {description && (
          <p className="text-xs text-muted-foreground">
            {description}
          </p>
        )}
      </div>
    </div>
  );
}

export function FinancialRatiosWidget({
  className,
  onHide,
}: {
  className?: string;
  onHide?: () => void;
}) {
  const yearRange = useCurrentYearRange();
  const { data, isLoading, error } = useReportsFinancialRatios(yearRange);
  // The mock report uses a top-level base currency instead of a range.
  const mockCurrency = data && typeof data === "object" && "baseCurrency" in data ? data.baseCurrency : undefined;
  const currency = data?.range === undefined ? mockCurrency : data.range?.baseCurrency;
  const dti = data?.ratios?.dti;
  const emergencyFund = data?.ratios?.emergencyFund;
  const liquidity = data?.ratios?.liquidityRatio;
  const burnRate = data?.ratios?.burnRate;

  return (
    <WidgetCard
      title="Financial Health"
      description="Key financial ratios"
      icon={<TrendingUp className="h-4 w-4 text-primary" />}
      isLoading={isLoading}
      error={error}
      className={cn("@container/financial-ratios", className)}
      onHide={onHide}
    >
      {data ? (
        <div className="grid grid-cols-1 gap-3 @sm/financial-ratios:grid-cols-2">
          <RatioCard
            title="Debt-to-Income"
            {...readRatio(dti, dti?.monthlyDebt, dti?.monthlyIncome, currency)}
            unit="%"
            icon={DollarSign}
            description="Estimated using current liabilities divided by 12"
          />
          <RatioCard
            title="Emergency Fund"
            {...readRatio(emergencyFund, emergencyFund?.liquidAssets, emergencyFund?.monthlyExpenses, currency, "months")}
            unit=" mo"
            icon={PiggyBank}
            description="Months of expenses covered"
          />
          <RatioCard
            title="Liquidity Ratio"
            {...readRatio(liquidity, liquidity?.liquidAssets, liquidity?.currentLiabilities, currency)}
            unit="x"
            icon={Wallet}
            description="Liquid assets vs liabilities"
          />
          <RatioCard
            title="Burn Rate"
            {...readRatio(burnRate, burnRate?.liquidAssets, burnRate?.monthlyExpenses, currency, "months")}
            unit=" mo"
            icon={Clock}
            description="Runway at current spending"
          />
        </div>
      ) : (
        <WidgetEmptyState
          title="No ratios yet"
          description="Add transactions or update account balances to compute ratios"
        />
      )}
    </WidgetCard>
  );
}
