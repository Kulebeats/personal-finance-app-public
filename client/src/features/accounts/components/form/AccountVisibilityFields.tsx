import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

/**
 * AccountVisibilityFields - Extracted from EditAccountModal (Rule 2 LOC)
 * The three visibility switches of the edit modal.
 */
export interface AccountVisibilityFieldsProps {
  isHidden: boolean;
  onIsHiddenChange: (value: boolean) => void;
  excludeFromNetWorth: boolean;
  onExcludeFromNetWorthChange: (value: boolean) => void;
  hideTransactions: boolean;
  onHideTransactionsChange: (value: boolean) => void;
}

export function AccountVisibilityFields({
  isHidden,
  onIsHiddenChange,
  excludeFromNetWorth,
  onExcludeFromNetWorthChange,
  hideTransactions,
  onHideTransactionsChange,
}: AccountVisibilityFieldsProps) {
  return (
    <div className="space-y-4">
      <h4 className="text-sm font-medium">Visibility</h4>

      <div className="flex items-center justify-between">
        <div className="space-y-0.5">
          <Label htmlFor="hide-account">Hide account</Label>
          <p className="text-xs text-muted-foreground">
            Hide this account from the accounts list
          </p>
        </div>
        <Switch
          id="hide-account"
          checked={isHidden}
          onCheckedChange={onIsHiddenChange}
        />
      </div>

      <div className="flex items-center justify-between">
        <div className="space-y-0.5">
          <Label htmlFor="exclude-net-worth">
            Exclude from net worth
          </Label>
          <p className="text-xs text-muted-foreground">
            Don't include this account in net worth calculations
          </p>
        </div>
        <Switch
          id="exclude-net-worth"
          checked={excludeFromNetWorth}
          onCheckedChange={onExcludeFromNetWorthChange}
        />
      </div>

      <div className="flex items-center justify-between">
        <div className="space-y-0.5">
          <Label htmlFor="hide-transactions">Hide transactions</Label>
          <p className="text-xs text-muted-foreground">
            Hide from cash flow and budget calculations
          </p>
        </div>
        <Switch
          id="hide-transactions"
          checked={hideTransactions}
          onCheckedChange={onHideTransactionsChange}
        />
      </div>
    </div>
  );
}
