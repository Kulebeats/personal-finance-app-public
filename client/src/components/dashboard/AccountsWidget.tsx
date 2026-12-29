import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useAccounts } from "@/hooks/useAccounts";
import { Link, useLocation } from "wouter";
import { BankLogo } from "@/components/BankLogo";
import { useFormatters } from "@/contexts/SettingsContext";
import { getAccountDisplayValue } from "@/features/accounts/utils/accountValue";
import type { Account } from "@/lib/api";
import { formatCurrency } from "@/lib/format";
import { isCurrencyCode } from "@shared/denomination";
import { Loader2 } from "lucide-react";
import { useId, type KeyboardEvent } from "react";
import { WidgetErrorState } from "./WidgetErrorState";

function readBalance(account: Account) {
  const amount = getAccountDisplayValue(account);
  const { currency, isAsset } = account;
  if (
    typeof isAsset !== "boolean" || !isCurrencyCode(currency) ||
    typeof amount !== "string" || !/^-?\d+(?:\.\d{1,2})?$/.test(amount)
  ) return null;

  let displayAmount = amount;
  let label: "Owed" | "Credit" | undefined;
  if (!/[1-9]/.test(amount)) {
    displayAmount = amount.replace(/^-/, "");
  } else if (!isAsset) {
    // The saved liability balance is the amount owed. Only the dashboard display flips its sign.
    const isCredit = amount.startsWith("-");
    displayAmount = isCredit ? amount.slice(1) : `-${amount}`;
    label = isCredit ? "Credit" : "Owed";
  }

  return { amount: displayAmount as `${number}`, currency, label };
}

export default function AccountsWidget() {
  const { data: accounts, isPending, fetchStatus, error, refetch } = useAccounts();
  const [, setLocation] = useLocation();
  const { numberFormat } = useFormatters();
  const balanceId = useId();

  const navigateToAccount = (accountId: string) => {
    setLocation(`/accounts/${accountId}`);
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    accountId: string
  ) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      navigateToAccount(accountId);
    }
  };

  if (isPending) {
    return (
      <Card className="col-span-1 shadow-sm border-border/50 bg-card h-full flex flex-col justify-center items-center p-6">
        <div role="status" className="flex flex-col items-center gap-2">
          <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-muted-foreground" />
          <span className={fetchStatus === "paused" ? "text-sm text-muted-foreground" : "sr-only"}>
            {fetchStatus === "paused" ? "Waiting for connection…" : "Loading accounts…"}
          </span>
        </div>
      </Card>
    );
  }

  if (error || !Array.isArray(accounts)) {
    return (
      <WidgetErrorState
        title="Unable to load accounts"
        message="We couldn't fetch your account list."
        onRetry={() => refetch()}
        className="h-full shadow-sm border-border/50"
      />
    );
  }

  return (
    <Card className="col-span-1 flex h-full min-h-0 min-w-0 flex-col border-border/50 bg-card shadow-sm transition-shadow duration-300 hover:shadow-md">
      <CardHeader className="shrink-0 border-b border-border/40 pb-4">
        <CardTitle className="text-base font-semibold text-foreground">Accounts</CardTitle>
      </CardHeader>
      <CardContent
        role="region"
        aria-label="Account balances"
        tabIndex={accounts.length ? 0 : undefined}
        className="min-h-0 flex-1 overflow-y-auto p-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
        onKeyDown={event => {
          if (event.key === " " || event.key === "Enter") event.stopPropagation();
        }}
        onPointerDown={event => {
          if (event.pointerType === "touch") event.stopPropagation();
        }}
      >
        {accounts.length === 0 ? (
          <div className="p-8 text-center text-muted-foreground">
            No accounts yet. Add your first account!
          </div>
        ) : (
          <div className="divide-y divide-border/40">
            {accounts.slice(0, 5).map((account, index) => {
              const balance = readBalance(account);
              const descriptionId = `${balanceId}-${index}`;
              return (
                <button
                  key={account.id}
                  type="button"
                  aria-label={`View ${account.name} account details`}
                  aria-describedby={descriptionId}
                  onClick={() => navigateToAccount(account.id)}
                  onKeyDown={event => handleRowKeyDown(event, account.id)}
                  className="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,45%)] items-start gap-3 p-4 text-left transition-colors hover:bg-muted/30 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-primary"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <BankLogo institution={account.institution || account.name} size="md" className="shrink-0" />
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <div className="text-sm font-medium text-foreground">{account.name}</div>
                      <div className="text-xs capitalize text-muted-foreground">{account.type}</div>
                    </div>
                  </div>
                  <div id={descriptionId} className="min-w-0 text-right [overflow-wrap:anywhere]">
                    <div className={cn(
                      "text-sm font-semibold",
                      balance && account.isAsset ? "text-emerald-600 dark:text-emerald-400" : "text-foreground",
                    )}>
                      {balance
                        ? formatCurrency(balance.amount, balance.currency, numberFormat)
                        : "Balance unavailable"}
                    </div>
                    {balance?.label && <div className="text-xs text-muted-foreground">{balance.label}</div>}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </CardContent>
      <div className="shrink-0 border-t border-border/40 bg-muted/20 p-3 text-center">
        <Link href="/accounts" className="inline-flex items-center max-md:min-h-11">
          <span className="cursor-pointer text-xs font-medium text-primary hover:underline">View all accounts</span>
        </Link>
      </div>
    </Card>
  );
}
