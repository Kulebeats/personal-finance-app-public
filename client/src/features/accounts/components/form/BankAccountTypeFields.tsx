import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SUPPORTED_CURRENCIES } from "../AccountModalData";

/**
 * BankAccountTypeFields - Extracted from AccountDetailsForm (client LOC limit)
 * Bank account sub-type (checking / savings / CD) and currency.
 */
export interface BankAccountTypeFieldsProps {
  accountSubType: string;
  onAccountSubTypeChange: (value: string) => void;
  currency: string;
  onCurrencyChange: (value: string) => void;
}

export function BankAccountTypeFields({
  accountSubType,
  onAccountSubTypeChange,
  currency,
  onCurrencyChange,
}: BankAccountTypeFieldsProps) {
  return (
    <div className="grid grid-cols-2 gap-4">
      <div className="space-y-2">
        <Label htmlFor="type">Account Type</Label>
        <Select
          value={accountSubType}
          onValueChange={onAccountSubTypeChange}
        >
          <SelectTrigger aria-label="Account Type" className="bg-background">
            <SelectValue placeholder="Select type" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="checking">Checking</SelectItem>
            <SelectItem value="savings">Savings</SelectItem>
            <SelectItem value="cd">CD</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label htmlFor="currency">Currency</Label>
        <Select value={currency} onValueChange={onCurrencyChange}>
          <SelectTrigger aria-label="Currency" className="bg-background">
            <SelectValue placeholder="Select currency" />
          </SelectTrigger>
          <SelectContent>
            {SUPPORTED_CURRENCIES.map((item) => (
              <SelectItem key={item.code} value={item.code}>
                {item.symbol} - {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
