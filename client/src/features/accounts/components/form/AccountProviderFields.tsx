import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { BankLogo } from "@/components/BankLogo";
import {
  AccountType,
  MOBILE_MONEY_PROVIDERS,
  ZAMBIAN_BANKS,
} from "../AccountModalData";

/**
 * AccountProviderFields - Extracted from AccountDetailsForm (client LOC limit)
 * The bank / mobile-money provider select and the investment type select.
 */
export interface AccountProviderFieldsProps {
  selectedType: AccountType;
  selectedBank: string;
  onSelectedBankChange: (value: string) => void;
  investmentType: string;
  onInvestmentTypeChange: (value: string) => void;
}

export function AccountProviderFields({
  selectedType,
  selectedBank,
  onSelectedBankChange,
  investmentType,
  onInvestmentTypeChange,
}: AccountProviderFieldsProps) {
  return (
    <>
      {selectedType === "bank" && (
        <div className="space-y-2">
          <Label>Select Bank</Label>
          <Select onValueChange={onSelectedBankChange} value={selectedBank}>
            <SelectTrigger aria-label="Select Bank" className="bg-background">
              <SelectValue placeholder="Select your bank" />
            </SelectTrigger>
            <SelectContent className="max-h-[200px]">
              {ZAMBIAN_BANKS.map((bank) => (
                <SelectItem key={bank} value={bank}>
                  <div className="flex items-center gap-2">
                    <BankLogo institution={bank} size="sm" />
                    <span>{bank}</span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {selectedType === "mobile-money" && (
        <div className="space-y-2">
          <Label>Provider</Label>
          <Select onValueChange={onSelectedBankChange} value={selectedBank}>
            <SelectTrigger aria-label="Provider" className="bg-background">
              <SelectValue placeholder="Select provider" />
            </SelectTrigger>
            <SelectContent>
              {MOBILE_MONEY_PROVIDERS.map((provider) => (
                <SelectItem key={provider} value={provider}>
                  <div className="flex items-center gap-2">
                    <BankLogo institution={provider} size="sm" />
                    <span>{provider}</span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {selectedType === "investment" && (
        <div className="space-y-2">
          <Label>Investment Type</Label>
          <Select
            value={investmentType}
            onValueChange={onInvestmentTypeChange}
          >
            <SelectTrigger aria-label="Investment Type" className="bg-background">
              <SelectValue placeholder="Select investment type" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="boz">BOZ Bonds</SelectItem>
              <SelectItem value="stocks">Stocks</SelectItem>
              <SelectItem value="retirement">Retirement Fund</SelectItem>
              <SelectItem value="crypto">Crypto</SelectItem>
              <SelectItem value="other">Other</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
    </>
  );
}
