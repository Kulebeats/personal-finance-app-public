import { FormControl, FormDescription, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";

export interface SettlementAccountOption {
  id: string;
  name: string;
}

interface TBillSettlementAccountFieldProps {
  value: string;
  onChange: (accountId: string) => void;
  accounts: SettlementAccountOption[];
  read: GrzAccountReadStatusProps;
}

interface GrzAccountReadStatusProps {
  phase: "waiting" | "failed" | "ready";
  online: boolean;
  lost: boolean;
  retry: () => void;
}

export function GrzAccountReadStatus({ phase, online, lost, retry }: GrzAccountReadStatusProps) {
  if (phase === "ready" && online && !lost) return null;
  return <div className="space-y-1 text-sm">
    {!online && <p role="status">Reconnect before recording this security.</p>}
    {phase === "waiting" && <p role="status">Waiting for eligible accounts.</p>}
    {phase === "failed" && <div role="alert">
      <p>Unable to load eligible accounts.</p>
      <Button type="button" variant="outline" size="sm" disabled={!online} onClick={retry}>Retry accounts</Button>
    </div>}
    {lost && <p role="status">The selected account is no longer available. Choose again before recording.</p>}
  </div>;
}

/**
 * A-42: the account a T-bill's maturity pays into. Required, because the
 * maturity run cannot settle a bill that names no account. Rendered inside a
 * FormField so the label, control and message share its ids.
 */
export function TBillSettlementAccountField({ value, onChange, accounts, read }: TBillSettlementAccountFieldProps) {
  return (
    <FormItem>
      <FormLabel>Settlement account</FormLabel>
      <Select value={value} onValueChange={onChange} disabled={read.phase !== "ready" || accounts.length === 0}>
        <FormControl>
          <SelectTrigger>
            <SelectValue placeholder="Choose an account" />
          </SelectTrigger>
        </FormControl>
        <SelectContent>
          {accounts.map(account => (
            <SelectItem key={account.id} value={account.id}>{account.name} (ZMW)</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {read.phase === "ready" && <FormDescription>
        {accounts.length > 0
          ? "At maturity, confirm the receipt to credit the face value, less withholding tax, to this account."
          : "Add a ZMW asset account first: you confirm the receipt into it at maturity."}
      </FormDescription>}
      <GrzAccountReadStatus {...read} />
      <FormMessage />
    </FormItem>
  );
}
