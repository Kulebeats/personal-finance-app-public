import { UseFormReturn } from "react-hook-form";
import { useMemo } from "react";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TransactionFormValues } from "./schema";
import type { Account, Category } from "@/lib/api";

interface TransactionAccountCategoryFieldsProps {
  form: UseFormReturn<TransactionFormValues>;
  accounts: Account[];
  categories: Category[];
  type: TransactionFormValues["type"];
  isTransferMode: boolean;
  isEditMode: boolean;
  isTransferTransaction: boolean;
  fromAccountId: TransactionFormValues["accountId"];
  isLoading: {
    accounts: boolean;
    categories: boolean;
  };
}

/**
 * The account select, then either the transfer destination (transfer mode)
 * or the category select grouped by category group (expense / income).
 */
export function TransactionAccountCategoryFields({
  form,
  accounts,
  categories,
  type,
  isTransferMode,
  isEditMode,
  isTransferTransaction,
  fromAccountId,
  isLoading,
}: TransactionAccountCategoryFieldsProps) {
  // Filter categories based on transaction type
  const filteredCategories = useMemo(() => {
    if (isTransferMode) return [];
    if (type === "expense") {
      return categories.filter((c) => c.groupType === "expense" || c.groupType === "expenses");
    }
    if (type === "income") {
      return categories.filter((c) => c.groupType === "income");
    }
    return categories;
  }, [categories, type, isTransferMode]);

  const groupedCategories = useMemo(() => {
    if (filteredCategories.length === 0) return [];
    const grouped = new Map<string, typeof filteredCategories>();
    for (const category of filteredCategories) {
      const groupName = category.groupName || "Other";
      const group = grouped.get(groupName);
      if (group) {
        group.push(category);
      } else {
        grouped.set(groupName, [category]);
      }
    }
    return Array.from(grouped.entries());
  }, [filteredCategories]);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      <FormField
        control={form.control}
        name="accountId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>
              {isTransferMode ? "From Account" : "Account"}
            </FormLabel>
            <Select
              onValueChange={field.onChange}
              value={field.value}
              disabled={
                isLoading.accounts || (isEditMode && !isTransferTransaction)
              }
            >
              <FormControl>
                <SelectTrigger>
                  <SelectValue
                    placeholder={
                      isLoading.accounts ? "Loading..." : "Select account"
                    }
                  />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                {accounts?.map((account) => (
                  <SelectItem key={account.id} value={account.id}>
                    {account.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FormMessage />
          </FormItem>
        )}
      />

      {isTransferMode ? (
        <FormField
          control={form.control}
          name="toAccountId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>To Account</FormLabel>
              <Select
                onValueChange={field.onChange}
                value={field.value}
                disabled={
                  isLoading.accounts || (isEditMode && !isTransferTransaction)
                }
              >
                <FormControl>
                  <SelectTrigger>
                    <SelectValue
                      placeholder={
                        isLoading.accounts
                          ? "Loading..."
                          : "Select destination"
                      }
                    />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {accounts
                    ?.filter((account) =>
                      fromAccountId ? account.id !== fromAccountId : true
                    )
                    .map((account) => (
                      <SelectItem key={account.id} value={account.id}>
                        {account.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <FormMessage />
            </FormItem>
          )}
        />
      ) : (
        <FormField
          control={form.control}
          name="categoryId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Category</FormLabel>
              <Select
                onValueChange={field.onChange}
                value={field.value ?? ""}
                disabled={isLoading.categories}
              >
                <FormControl>
                  <SelectTrigger>
                    <SelectValue
                      placeholder={
                        isLoading.categories
                          ? "Loading..."
                          : "Select category"
                      }
                    />
                  </SelectTrigger>
                </FormControl>
                <SelectContent className="max-h-[300px]">
                  <SelectItem value="_uncategorized">
                    Uncategorized
                  </SelectItem>
                  {groupedCategories.map(([groupName, groupCategories]) => (
                    <SelectGroup key={groupName}>
                      <SelectLabel>{groupName}</SelectLabel>
                      {groupCategories.map((category) => (
                        <SelectItem key={category.id} value={category.id}>
                          {category.icon ? (
                            <span className="mr-2">{category.icon}</span>
                          ) : null}
                          {category.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
              <FormMessage />
            </FormItem>
          )}
        />
      )}
    </div>
  );
}
