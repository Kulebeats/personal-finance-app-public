import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDenominatedAmount } from "@shared/denomination";
import { isLiabilityCredit } from "../utils/accountValue";

interface AccountGroupProps {
  title: string;
  amount?: number;
  currency?: string;
  totals?: Array<{ currency: string; amount: number }>;
  denominationUnavailable?: boolean;
  isLiability?: boolean;
  onToggle?: () => void;
}

export function AccountGroup({
  title,
  amount,
  currency,
  totals,
  denominationUnavailable,
  isLiability,
  onToggle,
}: AccountGroupProps) {
  // A debt shows as a minus; an overpaid liability shows as a labelled credit.
  const credits = new Set<string>();
  const amounts = (totals ?? (amount === undefined ? [] : [{ amount, currency }])).map(total => {
    const value = formatDenominatedAmount(isLiability ? -total.amount : total.amount, total.currency);
    if (value === null || !isLiability || !isLiabilityCredit(total.amount)) return value;
    const credit = `${value} credit`;
    credits.add(credit);
    return credit;
  });
  const labels = amounts.filter((value): value is string => value !== null);
  if (denominationUnavailable || amounts.some(value => value === null) || !amounts.length) labels.push("Balance denomination unavailable");
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onToggle?.();
    }
  };

  const label = `${title} account group, ${isLiability ? 'liability' : 'asset'} total ${labels.join("; ")}`;
  // NEW-37: a group with no toggle is a labelled group, not a button that does nothing.
  const toggleProps = onToggle
    ? { role: "button", tabIndex: 0, onClick: onToggle, onKeyDown: handleKeyDown, "aria-expanded": true, "aria-label": label }
    : { role: "group", "aria-label": label };
  return (
    <div
      {...toggleProps}
      className={cn("flex items-center justify-between py-3 px-1 group rounded-md",
        onToggle && "cursor-pointer hover:bg-muted/30 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2")}
    >
      <div className="flex items-center gap-2">
        {onToggle && <ChevronDown className="w-4 h-4 text-muted-foreground" aria-hidden="true" />}
        <span className="font-semibold text-foreground">{title}</span>
      </div>
      <div
        className={cn(
          "font-bold",
          isLiability ? "text-rose-600" : "text-foreground"
        )}
      >
        {labels.map(label => <div key={label} className={credits.has(label) ? "text-foreground" : undefined}>{label}</div>)}
      </div>
    </div>
  );
}
