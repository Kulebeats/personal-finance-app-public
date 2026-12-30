import type { ReactNode } from "react";
import { ArrowUpRight, ArrowDownRight } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import type { AnnualReportMoney } from "@/lib/annualComparison";
import { cn } from "@/lib/utils";

// ============================================================================
// MINI SPARKLINE COMPONENT
// ============================================================================

type SparklinePoint = { x: number; y: number };

interface SparklineProps {
  data: Array<number | null>;
  color: string;
  className?: string;
}

function Sparkline({ data, color, className }: SparklineProps) {
  const observed = data.filter((value) => value !== null);
  if (data.length < 2 || observed.length === 0) return null;

  const max = Math.max(...observed);
  const min = Math.min(...observed);
  const range = max - min || 1;
  if (!Number.isFinite(range)) return null;
  const height = 24;
  const width = 80;
  const step = width / (data.length - 1);

  const segments: SparklinePoint[][] = [];
  let segment: SparklinePoint[] = [];
  data.forEach((value, index) => {
    if (value === null) {
      segment = [];
      return;
    }
    if (segment.length === 0) segments.push(segment);
    segment.push({ x: index * step, y: height - ((value - min) / range) * height });
  });

  return (
    <svg
      className={cn("opacity-60", className)}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      {segments.map((points) => points.length === 1 ? (
        <circle key={points[0].x} cx={points[0].x} cy={points[0].y} r="1.5" fill={color} />
      ) : (
        <polyline
          key={points[0].x}
          points={points.map(({ x, y }) => `${x},${y}`).join(" ")}
          fill="none"
          stroke={color}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}

// ============================================================================
// SUMMARY CARD COMPONENT
// ============================================================================

interface AnnualSummaryCardProps {
  title: string;
  /** Null when there is no confirmed amount. */
  value: AnnualReportMoney | null;
  subtitle: string;
  changePct?: number;
  invertChange?: boolean;
  icon: ReactNode;
  accentColor: string;
  sparklineData?: Array<number | null>;
  formatValue: (amount: `${number}`, currency: string) => string;
}

export function AnnualSummaryCard({
  title,
  value,
  subtitle,
  changePct,
  invertChange = false,
  icon,
  accentColor,
  sparklineData,
  formatValue,
}: AnnualSummaryCardProps) {
  const change = typeof changePct === "number" && Number.isFinite(changePct) ? changePct : undefined;
  const isPositive =
    change !== undefined
      ? invertChange
        ? change <= 0
        : change >= 0
      : true;

  const displayChange =
    change !== undefined
      ? `${change >= 0 ? "+" : ""}${change.toFixed(1)}%`
      : null;

  return (
    <Card
      className={cn(
        "relative overflow-hidden group",
        "bg-linear-to-br from-card/80 to-card/40",
        "backdrop-blur-xl border-white/10",
        "shadow-lg shadow-black/5",
        "hover:shadow-xl hover:shadow-black/10",
        "hover:scale-[1.02]",
        "transition-all duration-300 ease-out",
      )}
    >
      {/* Accent glow */}
      <div
        className="absolute -top-12 -right-12 w-32 h-32 rounded-full blur-3xl opacity-20 group-hover:opacity-30 transition-opacity"
        style={{ backgroundColor: accentColor }}
      />

      <CardContent className="p-5 relative">
        {/* Header: Icon + Change Badge */}
        <div className="flex items-center justify-between mb-4">
          <div
            className="p-2.5 rounded-xl"
            style={{
              backgroundColor: `${accentColor}15`,
              boxShadow: `0 0 20px ${accentColor}10`,
            }}
          >
            {icon}
          </div>

          {displayChange && (
            <div
              className={cn(
                "flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold",
                isPositive
                  ? "bg-emerald-500/15 text-emerald-500"
                  : "bg-rose-500/15 text-rose-500",
              )}
            >
              {isPositive ? (
                <ArrowUpRight className="w-3.5 h-3.5" />
              ) : (
                <ArrowDownRight className="w-3.5 h-3.5" />
              )}
              {displayChange}
            </div>
          )}
        </div>

        {/* Content */}
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground/80 uppercase tracking-widest">
            {title}
          </p>
          <div className="flex items-end justify-between gap-2">
            <h3 className="text-2xl font-bold tracking-tight text-foreground">
              {value === null ? "Not available" : formatValue(value.amount, value.currency)}
            </h3>
            {sparklineData && sparklineData.length > 0 && (
              <Sparkline data={sparklineData} color={accentColor} />
            )}
          </div>
          <p className="text-xs text-muted-foreground/60">{subtitle}</p>
        </div>
      </CardContent>
    </Card>
  );
}
