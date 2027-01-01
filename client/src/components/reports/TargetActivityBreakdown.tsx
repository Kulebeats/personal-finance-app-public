import { CreditCard, Target } from "lucide-react";
import type { ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { useCurrentYearRange, useReportsSubcategoryBreakdown } from "@/hooks/use-reports";
import { userErrorMessage } from "@/lib/errorCopy";
import { formatBreakdownMoney, readBreakdownMoney, type BreakdownMoney } from "./breakdownMoney";
import { WidgetCard } from "./shared/WidgetCard";

const activity = {
  savingsContributions: {
    groupedBy: "goal",
    title: "Savings Contributions",
    description: "Contributions and corrections by savings goal",
    total: "Total contributions",
    listLabel: "Savings goals",
    empty: "No savings contributions for this period.",
    icon: Target,
    iconClass: "h-5 w-5 text-blue-500",
  },
  debt: {
    groupedBy: "liabilityAccount",
    title: "Debt Repayments",
    description: "Payments by receiving liability account",
    total: "Total repayments",
    listLabel: "Liability accounts",
    empty: "No debt repayments for this period.",
    icon: CreditCard,
    iconClass: "h-5 w-5 text-amber-500",
  },
} as const;

export type TargetActivityMetric = keyof typeof activity;

interface TargetActivityBreakdownProps {
  metric: TargetActivityMetric;
  title?: string;
  description?: string;
  className?: string;
  onHide?: () => void;
}

type ActivityItem = { id: string; label: string; value: BreakdownMoney };

function minorUnits({ amount }: BreakdownMoney): bigint {
  const [whole, fraction = ""] = amount.split(".");
  const magnitude = BigInt(whole.replace(/^-/, "")) * 100n + BigInt(fraction.padEnd(2, "0"));
  return amount.startsWith("-") ? -magnitude : magnitude;
}

function readActivity(
  data: ReportsSubcategoryBreakdownResponse | undefined,
  metric: TargetActivityMetric,
  from: string,
  to: string,
) {
  if (data?.type !== metric || !("groupedBy" in data) || data.groupedBy !== activity[metric].groupedBy ||
      data.range?.from !== from || data.range.to !== to || !Array.isArray(data.items)) return null;

  const currency = data.range.currency;
  const total = readBreakdownMoney(data.total, currency);
  if (!total) return null;

  const ids = new Set<string>();
  const items: ActivityItem[] = [];
  let net = 0n;
  for (const row of data.items) {
    if (!row || typeof row.id !== "string" || !row.id.trim() || ids.has(row.id) ||
        typeof row.label !== "string" || !row.label.trim()) return null;
    const value = readBreakdownMoney(row.value, currency);
    if (!value) return null;
    ids.add(row.id);
    items.push({ id: row.id, label: row.label, value });
    net += minorUnits(value);
  }
  return net === minorUnits(total) ? { items, total } : null;
}

export function TargetActivityBreakdown({ metric, title, description, className, onHide }: TargetActivityBreakdownProps) {
  const { from, to } = useCurrentYearRange();
  const query = useReportsSubcategoryBreakdown({ from, to, type: metric });
  const loading = query.isLoading || query.isFetching || query.isPaused;
  const report = loading || query.error ? null : readActivity(query.data, metric, from, to);
  const metadata = activity[metric];
  const Icon = metadata.icon;

  return (
    <WidgetCard
      title={title || metadata.title}
      description={description || metadata.description}
      icon={<Icon className={metadata.iconClass} aria-hidden="true" />}
      className={className}
      onHide={onHide}
      isLoading={loading && !query.isPaused}
    >
      {query.isPaused ? (
        <p role="status" className="text-sm text-muted-foreground">Waiting for a connection to load this report.</p>
      ) : report ? (
        <div className="space-y-3 text-sm">
          <dl>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 font-semibold">
              <dt>{metadata.total}</dt>
              <dd className="font-mono tabular-nums [overflow-wrap:anywhere]">{formatBreakdownMoney(report.total)}</dd>
            </div>
          </dl>
          {report.items.length > 0 ? (
            <ul role="list" aria-label={metadata.listLabel} className="divide-y border-t">
              {report.items.map(({ id, label, value }) => (
                <li key={id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2">
                  <span className="[overflow-wrap:anywhere]">{label}</span>
                  <span className="font-mono tabular-nums [overflow-wrap:anywhere]">{formatBreakdownMoney(value)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">{metadata.empty}</p>
          )}
        </div>
      ) : (
        <WidgetErrorState
          title="Unable to load breakdown"
          message={userErrorMessage(query.error, "The report could not be loaded. Try again.")}
          onRetry={() => { void query.refetch({ cancelRefetch: false }); }}
          className="border-none shadow-none"
        />
      )}
    </WidgetCard>
  );
}
