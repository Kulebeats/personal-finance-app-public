import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import type { CustomComparisonPeriod, ReportsBreakdownGroupBy, ReportsCustomResponse } from "@shared/reports";
import { householdCalendarToday } from "@/lib/calendarZone";
import { isSameMoney } from "@/lib/money";
import { formatBreakdownMoney, readBreakdownMoney } from "./breakdownMoney";

const dateFormatter = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2 });
const supportedCurrencies = typeof Intl.supportedValuesOf === "function"
  ? new Set(Intl.supportedValuesOf("currency")) : undefined;

export type ComparisonBalance = { asOf: string; value: MoneyDto };

type ComparisonProps = {
  comparison: ReportsCustomResponse["comparison"];
  metric: string;
  metricLabel: string;
  groupBy?: ReportsBreakdownGroupBy;
  currency: string | undefined;
  year: number;
  currentTotal: unknown;
  currentExactTotal?: unknown;
  balance?: ComparisonBalance;
};

export function isSelectedDay(day: unknown, year: number): day is string {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && day.startsWith(`${year}-`)
    && new Date(day).toJSON()?.slice(0, 10) === day;
}

function dateInPeriod(asOf: unknown, period: CustomComparisonPeriod, year: number): asOf is string {
  return isSelectedDay(asOf, year) && asOf >= period.from && asOf <= period.to;
}

function validPeriod(period: CustomComparisonPeriod | undefined, year: number): period is CustomComparisonPeriod {
  return !!period && period.from === `${year}-01-01` && isSelectedDay(period.to, year)
    && (period.asOf === undefined || dateInPeriod(period.asOf, period, year));
}

function readComparison({ comparison, metric, currency, year, currentTotal, currentExactTotal, balance }: ComparisonProps) {
  if (!comparison || comparison.metric !== metric || !isCurrencyCode(currency) || comparison.currency !== currency
    || (supportedCurrencies && !supportedCurrencies.has(currency))) return null;

  const { current, previous } = comparison;
  if (!validPeriod(current, year) || !validPeriod(previous, year - 1)) return null;
  const today = householdCalendarToday();
  const yearEnd = `${year}-12-31`;
  if (current.to !== (today < yearEnd ? today : yearEnd)) return null;

  // The rendered date spans come from the report. Reject a prior cutoff that doesn't pair with this one.
  const monthDay = current.to.slice(5);
  if (previous.to !== `${year - 1}-${monthDay === "02-29" ? "02-28" : monthDay}`) return null;

  if (metric === "savingsRate") {
    if (typeof current.value !== "number" || typeof previous.value !== "number"
      || !Number.isFinite(current.value) || !Number.isFinite(previous.value) || current.value !== currentTotal) return null;
    return { current: percent.format(current.value / 100), previous: percent.format(previous.value / 100) };
  }

  const currentMoney = readBreakdownMoney(current.value, currency);
  const previousMoney = readBreakdownMoney(previous.value, currency);
  if (!currentMoney || !previousMoney) return null;
  if (metric === "netWorth") {
    if (!balance || current.asOf !== balance.asOf || previous.asOf === undefined
      || !isSameMoney(currentMoney, balance.value)) return null;
  } else if (typeof currentTotal !== "number" || !Number.isFinite(currentTotal) || Number(currentMoney.amount) !== currentTotal) {
    return null;
  } else if (currentExactTotal !== undefined) {
    const exactTotal = readBreakdownMoney(currentExactTotal, currency);
    if (!exactTotal || !isSameMoney(currentMoney, exactTotal)) return null;
  }
  return { current: formatBreakdownMoney(currentMoney), previous: formatBreakdownMoney(previousMoney) };
}

function ReportDay({ day }: { day: string }) {
  return <time dateTime={day}>{dateFormatter.format(new Date(day))}</time>;
}

function ComparisonPeriod({ label, period, value, showAsOf }: {
  label: string;
  period: CustomComparisonPeriod;
  value: string;
  showAsOf: boolean;
}) {
  return (
    <div>
      <dt className="font-medium text-foreground">{label}</dt>
      <dd><ReportDay day={period.from} /> – <ReportDay day={period.to} /></dd>
      {showAsOf && period.asOf && <dd>As of <ReportDay day={period.asOf} /></dd>}
      <dd className="font-medium text-foreground">{value}</dd>
    </div>
  );
}

export function CustomChartComparison(props: ComparisonProps) {
  const values = readComparison(props);
  if (!values || !props.comparison) {
    return <p className="mb-2 text-sm text-muted-foreground">Comparison unavailable</p>;
  }
  const title = `Comparison (${props.metricLabel})`;
  const showAsOf = props.metric === "netWorth";
  const tagMetric = props.groupBy === "tag" && (props.metric === "income" ? "income" : "expense");
  const currentLabel = tagMetric ? `Current ${tagMetric} tag total` : "Current";
  const previousLabel = tagMetric ? `Last year's ${tagMetric} tag total` : "Last year";
  return (
    <section aria-label={title} className="mb-3 text-sm text-muted-foreground">
      <h3 className="mb-1 font-medium text-foreground">{title}</h3>
      <dl className="grid gap-2 sm:grid-cols-2">
        <ComparisonPeriod label={currentLabel} period={props.comparison.current} value={values.current} showAsOf={showAsOf} />
        <ComparisonPeriod label={previousLabel} period={props.comparison.previous} value={values.previous} showAsOf={showAsOf} />
      </dl>
      {tagMetric && (
        <p className="mt-2">
          Each transaction counts once per tag in this household. Transactions without household tags count once in Untagged.
          Tag totals can differ from {tagMetric === "income" ? "total income" : "total spending"}.
        </p>
      )}
    </section>
  );
}
