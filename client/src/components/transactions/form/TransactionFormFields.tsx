import { UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { MerchantCombobox } from "@/components/merchants/MerchantCombobox";
import { TransferRateField } from "./TransferRateField";
import { TransactionOwnerField } from "./TransactionOwnerField";
import { TransactionTypeField, type ReceiptHandler } from "./TransactionTypeField";
import { TransactionAmountDateFields } from "./TransactionAmountDateFields";
import { TransactionAccountCategoryFields } from "./TransactionAccountCategoryFields";
import { TransactionFormValues } from "./schema";
import { cleanMerchantName } from "@/lib/transactionFormUtils";
import type { Account, Category } from "@/lib/api";
import type { Merchant } from "@/hooks/use-settings";

interface TransactionSettings {
  currency: string;
  dateFormat?: string;
}

interface MerchantCreator {
  isPending: boolean;
  mutateAsync?: (data: { name: string; logoUrl: string | null }) => Promise<Merchant>;
}

interface TransactionFormFieldsProps {
  form: UseFormReturn<TransactionFormValues>;
  settings: TransactionSettings;
  accounts: Account[];
  categories: Category[];
  isEditMode: boolean;
  isTransferTransaction: boolean;
  receipt: ReceiptHandler;
  createMerchant: MerchantCreator;
  isLoading: {
    accounts: boolean;
    categories: boolean;
  };
}

export function TransactionFormFields({
  form,
  settings,
  accounts,
  categories,
  isEditMode,
  isTransferTransaction,
  receipt,
  createMerchant,
  isLoading,
}: TransactionFormFieldsProps) {
  const type = form.watch("type");
  const isTransferMode = type === "transfer";
  const isIncomeMode = type === "income";
  const merchantNameValue = form.watch("merchantName") || "";
  const merchantIdValue = form.watch("merchantId") || "";
  const fromAccountId = form.watch("accountId");
  // The amount is saved in the chosen account's currency, so that is the one to show.
  const amountCurrency = accounts.find((account) => account.id === fromAccountId)?.currency || settings.currency;
  const disableTransferSelection = isEditMode && !isTransferTransaction;

  const handleMerchantInputChange = () => {
    if (merchantIdValue) {
      form.setValue("merchantId", "", { shouldValidate: true });
    }
  };

  const handleMerchantSelect = (merchant: {
    id: string;
    name: string;
    defaultCategoryId?: string | null;
  }) => {
    form.setValue("merchantName", merchant.name, { shouldValidate: true });
    form.setValue("merchantId", merchant.id, { shouldValidate: true });
    if (!isTransferMode && merchant.defaultCategoryId) {
      form.setValue("categoryId", merchant.defaultCategoryId, {
        shouldValidate: true,
      });
    }
  };

  const handleCreateMerchant = async (name: string) => {
    const cleanedName = cleanMerchantName(name);
    if (!cleanedName || createMerchant.isPending || !createMerchant.mutateAsync) return null;
    try {
      const created = await createMerchant.mutateAsync({
        name: cleanedName,
        logoUrl: null,
      });
      return created;
    } catch (error) {
      console.error("Failed to create merchant:", error);
      return null;
    }
  };

  const clearMerchantSelection = () => {
    form.setValue("merchantName", "", { shouldValidate: true });
    form.setValue("merchantId", "", { shouldValidate: true });
  };

  return (
    <div className="space-y-6">
      <TransactionTypeField
        form={form}
        isTransferTransaction={isTransferTransaction}
        disableTransferSelection={disableTransferSelection}
        receipt={receipt}
      />

      <TransactionAmountDateFields form={form} currency={amountCurrency} type={type} />

      <FormField
        control={form.control}
        name="merchantName"
        render={({ field }) => (
          <FormItem>
            <FormLabel>
              {isTransferMode ? "Description (Optional)" : "Merchant / Name"}
            </FormLabel>
            {isTransferMode ? (
              <FormControl>
                <Input placeholder="e.g. Savings transfer" {...field} />
              </FormControl>
            ) : (
              <FormControl>
                <MerchantCombobox
                  value={merchantNameValue}
                  selectedMerchantId={merchantIdValue}
                  onInputChange={(value) => {
                    field.onChange(value);
                    handleMerchantInputChange();
                  }}
                  onSelect={handleMerchantSelect}
                  onCreate={handleCreateMerchant}
                  onClear={clearMerchantSelection}
                  isCreatePending={createMerchant.isPending}
                  placeholder={
                    isIncomeMode ? "Income (auto)" : "Select merchant"
                  }
                  disabled={isIncomeMode}
                />
              </FormControl>
            )}
            <FormMessage />
          </FormItem>
        )}
      />

      <TransactionAccountCategoryFields
        form={form}
        accounts={accounts}
        categories={categories}
        type={type}
        isTransferMode={isTransferMode}
        isEditMode={isEditMode}
        isTransferTransaction={isTransferTransaction}
        fromAccountId={fromAccountId}
        isLoading={isLoading}
      />

      <TransferRateField form={form} accounts={accounts} />

      {/* A transfer has no owner choice: the server records who made it. */}
      {!isTransferMode && <TransactionOwnerField form={form} isEditMode={isEditMode} />}

      <FormField
        control={form.control}
        name="notes"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Notes</FormLabel>
            <FormControl>
              <Textarea
                placeholder="Add details about this transaction..."
                className="resize-none"
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </div>
  );
}
