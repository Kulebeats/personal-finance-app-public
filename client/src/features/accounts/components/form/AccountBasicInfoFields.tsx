import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Account } from "@/lib/api";
import { PropertyFields } from "./PropertyFields";

/**
 * AccountBasicInfoFields - Extracted from EditAccountModal (Rule 2 LOC)
 * Name, type, institution and the property/vehicle fields of the edit modal.
 */
const accountTypes = [
  { value: "checking", label: "Checking" },
  { value: "savings", label: "Savings" },
  { value: "credit", label: "Credit Card" },
  { value: "cash", label: "Cash" },
  { value: "mobile_money", label: "Mobile Money" },
  { value: "investment", label: "Investment" },
  { value: "loan", label: "Loan" },
  { value: "mortgage", label: "Mortgage" },
  { value: "other_liability", label: "Other Liability" },
  { value: "real_estate", label: "Real Estate" },
  { value: "vehicle", label: "Vehicle" },
  { value: "other", label: "Other" },
];

export interface AccountBasicInfoFieldsProps {
  disabled: boolean;
  name: string;
  onNameChange: (value: string) => void;
  type: Account["type"];
  onTypeChange: (value: Account["type"]) => void;
  institution: string;
  onInstitutionChange: (value: string) => void;
  estimatedValue: string;
  onEstimatedValueChange: (value: string) => void;
  purchaseDate: string;
  onPurchaseDateChange: (value: string) => void;
  address: string;
  onAddressChange: (value: string) => void;
}

export function AccountBasicInfoFields({
  disabled,
  name,
  onNameChange,
  type,
  onTypeChange,
  institution,
  onInstitutionChange,
  estimatedValue,
  onEstimatedValueChange,
  purchaseDate,
  onPurchaseDateChange,
  address,
  onAddressChange,
}: AccountBasicInfoFieldsProps) {
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="name">Account Name</Label>
        <Input
          id="name"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="Account name"
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="type">Account Type</Label>
        <Select disabled={disabled} value={type} onValueChange={(value) => onTypeChange(value as Account["type"])}>
          <SelectTrigger aria-label="Account Type">
            <SelectValue placeholder="Select type" />
          </SelectTrigger>
          <SelectContent>
            {accountTypes.map((t) => (
              <SelectItem key={t.value} value={t.value}>
                {t.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="institution">Institution</Label>
        <Input
          id="institution"
          value={institution}
          onChange={(e) => onInstitutionChange(e.target.value)}
          placeholder="Bank or institution name"
        />
      </div>

      {(type === "real_estate" || type === "vehicle") && (
        <PropertyFields
          estimatedValue={estimatedValue}
          onEstimatedValueChange={onEstimatedValueChange}
          purchaseDate={purchaseDate}
          onPurchaseDateChange={onPurchaseDateChange}
          address={address}
          onAddressChange={onAddressChange}
          showAddress={type === "real_estate"}
        />
      )}
    </div>
  );
}
