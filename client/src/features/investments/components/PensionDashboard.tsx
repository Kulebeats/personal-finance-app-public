import { useState } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import {
  usePensionHoldings,
  usePensionContributions,
} from "@/hooks/useInvestments";
import { useFormatters } from "@/contexts/SettingsContext";
import { Wallet, History, Building2, PiggyBank } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import { calendarDateAsLocalDate } from "@/lib/calendarZone";
import { totalsByCurrency } from "@/lib/currencyTotals";
import { toMoneyNumber } from "@/lib/money";
import type { PensionHolding } from "@/hooks/investments";

export function PensionDashboard() {
  const { data: holdings, isLoading, isError } = usePensionHoldings();
  const { formatCurrency, formatDate } = useFormatters();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
        </div>
        <Skeleton className="h-[400px] w-full" />
      </div>
    );
  }

  if (!holdings) {
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        Your pensions could not be loaded. Reload the page to try again.
      </p>
    );
  }

  const totals = totalsByCurrency(
    holdings
      .filter((holding) => holding.currentBalance !== null)
      .map((holding) => ({ currency: holding.currency, amount: holding.currentBalance }))
  );
  const providers = new Set(holdings.map((holding) => holding.providerName)).size;
  const selected = holdings.find((holding) => holding.id === selectedId) ?? holdings[0];

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-700">
      {isError && (
        <p role="alert" className="text-sm text-muted-foreground">
          Your pensions could not be refreshed. These figures may be out of date.
        </p>
      )}
      {/* Overview Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card className="glass-card border-l-4 border-l-primary overflow-hidden relative">
          <div className="absolute top-0 right-0 p-4 opacity-10">
            <PiggyBank className="h-16 w-16" />
          </div>
          <CardHeader className="pb-2">
            <CardTitle className="text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground flex items-center gap-2">
              <PiggyBank className="h-4 w-4 text-primary" /> Total Pension
              Assets
            </CardTitle>
          </CardHeader>
          <CardContent>
            {totals.map(({ currency, total }) => (
              <div key={currency} className="text-3xl font-black tracking-tighter">
                {formatCurrency(total, currency)}
              </div>
            ))}
            <p className="text-[10px] font-bold text-muted-foreground/60 mt-1 uppercase">
              {totals.length === 0
                ? "No balances recorded"
                : totals.length > 1 ? "Total in each currency" : "Recorded balances"}
            </p>
          </CardContent>
        </Card>

        <Card className="glass-card border-l-4 border-l-slate-400 overflow-hidden relative">
          <div className="absolute top-0 right-0 p-4 opacity-10">
            <Building2 className="h-16 w-16" />
          </div>
          <CardHeader className="pb-2">
            <CardTitle className="text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground flex items-center gap-2">
              <Building2 className="h-4 w-4 text-slate-500" /> Providers
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-black tracking-tighter">
              {providers}
            </div>
            <p className="text-[10px] font-bold text-muted-foreground/60 mt-1 uppercase">
              With a recorded pension
            </p>
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Holdings List */}
        <Card className="lg:col-span-1">
          <CardHeader>
            <CardTitle>Your Pensions</CardTitle>
            <CardDescription>Listed by provider</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              {holdings.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  aria-pressed={selected?.id === h.id}
                  className={`block w-full text-left p-3 rounded-lg border transition-colors ${
                    selected?.id === h.id
                      ? "bg-primary/5 border-primary/50"
                      : "hover:bg-muted"
                  }`}
                  onClick={() => setSelectedId(h.id)}
                >
                  <div className="flex justify-between items-start mb-1">
                    <span className="font-bold text-sm">{h.providerName}</span>
                    <span className="text-xs font-medium uppercase text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                      {h.pensionType}
                    </span>
                  </div>
                  <div className="text-lg font-bold">
                    {h.currentBalance === null
                      ? "Balance not recorded"
                      : formatCurrency(toMoneyNumber(h.currentBalance), h.currency)}
                  </div>
                  {h.accountNumber && (
                    <div className="text-[10px] text-muted-foreground mt-1">
                      Acc: {h.accountNumber}
                    </div>
                  )}
                  {h.projectedRetirementDate && (
                    <div className="text-[10px] text-muted-foreground mt-1">
                      Expected retirement: {formatDate(calendarDateAsLocalDate(h.projectedRetirementDate))}
                    </div>
                  )}
                </button>
              ))}

              {holdings.length === 0 && (
                <p className="text-center text-muted-foreground text-sm py-8">
                  No pension holdings added yet.
                </p>
              )}
            </div>
          </CardContent>
        </Card>

        {/* Details & Charts */}
        <div className="lg:col-span-2 space-y-6">
          {selected && <ContributionChart holding={selected} />}
        </div>
      </div>
    </div>
  );
}

const axisAmount = new Intl.NumberFormat("en-GB", { notation: "compact" });

function ContributionChart({ holding }: { holding: PensionHolding }) {
  const { data, isLoading } = usePensionContributions(holding.id);
  const { formatCurrency } = useFormatters();
  const contributions = data?.map((row) => ({
    date: row.date,
    employee: toMoneyNumber(row.employeeContribution),
    employer: toMoneyNumber(row.employerContribution),
  }));

  return (
    <Card>
      <CardHeader>
        <div className="flex justify-between items-center">
          <div>
            <CardTitle className="text-base">Contribution History</CardTitle>
            <CardDescription>{holding.providerName}, in {holding.currency}</CardDescription>
          </div>
          <History className="h-4 w-4 text-muted-foreground" />
        </div>
      </CardHeader>
      <CardContent className="h-[250px] pt-4">
        {isLoading ? (
          <Skeleton className="w-full h-full" />
        ) : !contributions ? (
          <p role="alert" className="text-sm text-muted-foreground">
            Contributions could not be loaded.
          </p>
        ) : contributions.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-2">
            <Wallet className="h-8 w-8 opacity-20" />
            <p className="text-xs">No contribution history available</p>
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={contributions}>
              <CartesianGrid
                strokeDasharray="3 3"
                vertical={false}
                stroke="hsl(var(--muted))"
              />
              <XAxis
                dataKey="date"
                axisLine={false}
                tickLine={false}
                tickFormatter={(val) =>
                  calendarDateAsLocalDate(val).toLocaleDateString("en-GB", {
                    month: "short",
                    year: "2-digit",
                  })
                }
                tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }}
              />
              <YAxis
                axisLine={false}
                tickLine={false}
                tickFormatter={(val: number) => axisAmount.format(val)}
                tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: "hsl(var(--background))",
                  border: "1px solid hsl(var(--border))",
                  borderRadius: "8px",
                }}
                formatter={(value: number) => formatCurrency(value, holding.currency)}
              />
              <Legend />
              <Bar
                dataKey="employee"
                name="Employee"
                fill="#3b82f6"
                radius={[2, 2, 0, 0]}
              />
              <Bar
                dataKey="employer"
                name="Employer"
                fill="#10b981"
                radius={[2, 2, 0, 0]}
              />
            </BarChart>
          </ResponsiveContainer>
        )}
      </CardContent>
    </Card>
  );
}
