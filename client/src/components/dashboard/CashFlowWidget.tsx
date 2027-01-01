import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis } from "recharts";
import { useFormatters } from "@/contexts/SettingsContext";
import { useReportsCashflow, useLastNMonthsRange } from "@/hooks/use-reports";
import { Loader2, TrendingUp, AlertCircle, ArrowUpRight, ArrowDownRight } from "lucide-react";
import { isCanonicalImportDate } from "@shared/import-date";
import type { ReportsCashflowResponse } from "@shared/reports";
import { isCashflowMoney } from "./cashflowMoney";

type ExactAmount = { amount: `${number}`; currency: string };
type ChartMonth = {
  name: string; income: number; expenses: number;
  amounts: { income: ExactAmount; expenses: ExactAmount };
};

function readChartData(data: ReportsCashflowResponse | undefined, from: string, to: string): ChartMonth[] | null {
  if (!data || !Array.isArray(data.series)) return null;
  const { range } = data;
  if (!range || range.from !== from || range.to !== to || range.interval !== "month" ||
      typeof range.baseCurrency !== "string" || !range.baseCurrency || range.baseCurrency.trim() !== range.baseCurrency) return null;

  const chartData: ChartMonth[] = [];
  const firstMonth = `${from.slice(0, 7)}-01`;
  const lastMonth = `${to.slice(0, 7)}-01`;
  let previousMonth = "";
  for (const row of data.series) {
    if (!row || typeof row.periodStart !== "string" || !isCanonicalImportDate(row.periodStart) ||
        !row.periodStart.endsWith("-01") || row.periodStart < firstMonth || row.periodStart > to ||
        row.periodStart <= previousMonth || row.periodEnd !== row.periodStart ||
        !isCashflowMoney(row.income, range.baseCurrency) || !isCashflowMoney(row.expenses, range.baseCurrency)) return null;

    previousMonth = row.periodStart;
    const expenseAmount = row.expenses.amount.replace(/^-/, "") as `${number}`;
    const income = Number(row.income.amount);
    const expenses = Number(expenseAmount);
    if (!Number.isFinite(income) || !Number.isFinite(expenses)) return null;
    chartData.push({
      name: new Date(`${row.periodStart}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }),
      income,
      expenses,
      amounts: { income: row.income, expenses: { amount: expenseAmount, currency: row.expenses.currency } },
    });
  }
  return chartData.length === 0 || previousMonth === lastMonth ? chartData : null;
}

export default function CashFlowWidget() {
  const { formatCurrency } = useFormatters();
  const { from, to } = useLastNMonthsRange(6);

  const { data, isLoading, isPending, isError, isFetching, refetch } = useReportsCashflow({
    from,
    to,
    interval: "month",
  });

  if (isLoading || isPending) {
    return (
      <Card className="col-span-1 shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground uppercase tracking-wider">Cash Flow</CardTitle>
        </CardHeader>
        <CardContent className="flex items-center justify-center h-[260px]">
          <output aria-live="polite" aria-label="Loading cash flow data">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </output>
        </CardContent>
      </Card>
    );
  }

  const chartData = isError ? null : readChartData(data, from, to);
  if (!chartData) {
    return (
      <Card className="col-span-1 shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground uppercase tracking-wider">Cash Flow</CardTitle>
        </CardHeader>
        <CardContent role="alert" className="flex flex-col items-center justify-center h-[260px] gap-2">
          <AlertCircle className="w-8 h-8 text-destructive" aria-hidden="true" />
          <p className="text-sm text-muted-foreground">Failed to load cash flow data.</p>
          <Button type="button" variant="outline" size="sm" disabled={isFetching}
            onClick={() => { void refetch({ cancelRefetch: false }); }}>
            Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!chartData.length) {
    return (
      <Card className="col-span-1 shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground uppercase tracking-wider">Cash Flow</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col items-center justify-center h-[260px] gap-2">
          <TrendingUp className="w-8 h-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">No data available</p>
        </CardContent>
      </Card>
    );
  }

  const latestMonth = chartData[chartData.length - 1];
  const formatAmount = ({ amount, currency }: ExactAmount) => formatCurrency(amount, currency);

  return (
    <Card className="col-span-1 shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground uppercase tracking-wider">Cash Flow</CardTitle>
        <div className="flex gap-2">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <ArrowUpRight className="w-3 h-3 text-emerald-500" aria-hidden="true" />
                <div className="w-2 h-2 rounded-full bg-emerald-500" aria-hidden="true"></div>
                In
            </div>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <ArrowDownRight className="w-3 h-3 text-rose-500" aria-hidden="true" />
                <div className="w-2 h-2 rounded-full bg-rose-500" aria-hidden="true"></div>
                Out
            </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="flex justify-between items-end mb-4">
            <div>
                <span className="text-xs text-muted-foreground block mb-1">Income</span>
                <div className="text-xl font-bold text-emerald-600 dark:text-emerald-400">
                  {formatAmount(latestMonth.amounts.income)}
                </div>
            </div>
            <div className="text-right">
                <span className="text-xs text-muted-foreground block mb-1">Expenses</span>
                <div className="text-xl font-bold text-rose-600 dark:text-rose-400">
                  {formatAmount(latestMonth.amounts.expenses)}
                </div>
            </div>
        </div>
        <div className="h-[180px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chartData} barGap={4}>
              <XAxis
                dataKey="name"
                axisLine={false}
                tickLine={false}
                tick={{ fontSize: 12, fill: 'hsl(var(--muted-foreground))' }}
                dy={10}
              />
              <Tooltip
                cursor={{ fill: 'transparent' }}
                contentStyle={{
                    backgroundColor: 'hsl(var(--popover))',
                    borderColor: 'hsl(var(--border))',
                    borderRadius: 'var(--radius)',
                    boxShadow: 'var(--shadow-md)'
                }}
                formatter={(_value, _name, item) => {
                  const month = item.payload as ChartMonth | undefined;
                  const key = item.dataKey;
                  if (!month || (key !== "income" && key !== "expenses")) return ["Unavailable", "Amount"];
                  return [formatAmount(month.amounts[key]), key === "income" ? "Income" : "Expenses"];
                }}
              />
              <Bar dataKey="income" fill="hsl(var(--chart-income))" radius={[4, 4, 0, 0]} maxBarSize={40} />
              <Bar dataKey="expenses" fill="hsl(var(--chart-expense))" radius={[4, 4, 0, 0]} maxBarSize={40} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}
