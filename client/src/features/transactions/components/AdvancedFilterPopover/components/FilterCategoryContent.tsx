import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { parseMoneyInputNumber } from "@/lib/money";
import type { useCategories } from "@/hooks/useCategories";
import type { useAccounts } from "@/hooks/useAccounts";
import type { useTags } from "@/hooks/useTags";
import type { TransactionFilters } from "../../../types";

export type FilterCategory =
  | "categories"
  | "accounts"
  | "tags"
  | "amount"
  | "type"
  | "status";

export type UpdateFilter = <K extends keyof TransactionFilters>(
  key: K,
  value: TransactionFilters[K],
) => void;

type CategoryOption = NonNullable<
  ReturnType<typeof useCategories>["data"]
>["categories"][number];
type AccountOption = NonNullable<ReturnType<typeof useAccounts>["data"]>[number];
type TagOption = NonNullable<ReturnType<typeof useTags>["data"]>[number];

interface FilterCategoryContentProps {
  selectedCategory: FilterCategory;
  tempFilters: TransactionFilters;
  updateFilter: UpdateFilter;
  toggleTagSelection: (tagId: string) => void;
  categories: CategoryOption[];
  accounts: AccountOption[];
  tags: TagOption[];
}

// The filter type holds single IDs for account/category, so the checkbox UI
// behaves as a single select that can be deselected: click the selected item
// to clear it, click another to select it.
const toggleSelection = (currentId: string | null, newId: string) => {
  return currentId === newId ? null : newId;
};

/** Right-hand pane of AdvancedFilterPopover for the selected filter category. */
export function FilterCategoryContent({
  selectedCategory,
  tempFilters,
  updateFilter,
  toggleTagSelection,
  categories,
  accounts,
  tags,
}: FilterCategoryContentProps) {
  switch (selectedCategory) {
    case "categories":
      return (
        <div className="space-y-4">
          <div className="space-y-2">
            {categories.map((cat) => (
              <div key={cat.id} className="flex items-center space-x-2">
                <Checkbox
                  id={`cat-${cat.id}`}
                  checked={tempFilters.categoryId === cat.id}
                  onCheckedChange={() =>
                    updateFilter(
                      "categoryId",
                      toggleSelection(tempFilters.categoryId, cat.id),
                    )
                  }
                />
                <Label
                  htmlFor={`cat-${cat.id}`}
                  className="text-sm font-normal"
                >
                  {cat.name}
                </Label>
              </div>
            ))}
            {categories.length === 0 && (
              <div className="text-sm text-muted-foreground p-2">
                No categories found.
              </div>
            )}
          </div>
        </div>
      );

    case "accounts":
      return (
        <div className="space-y-4">
          <div className="space-y-2">
            {accounts.map((acc) => (
              <div key={acc.id} className="flex items-center space-x-2">
                <Checkbox
                  id={`acc-${acc.id}`}
                  checked={tempFilters.accountId === acc.id}
                  onCheckedChange={() =>
                    updateFilter(
                      "accountId",
                      toggleSelection(tempFilters.accountId, acc.id),
                    )
                  }
                />
                <Label
                  htmlFor={`acc-${acc.id}`}
                  className="text-sm font-normal"
                >
                  {acc.name}
                </Label>
              </div>
            ))}
            {accounts.length === 0 && (
              <div className="text-sm text-muted-foreground p-2">
                No accounts found.
              </div>
            )}
          </div>
        </div>
      );

    case "tags":
      return (
        <div className="space-y-4">
          <div className="space-y-2">
            {tags.map((tag) => (
              <div key={tag.id} className="flex items-center space-x-2">
                <Checkbox
                  id={`tag-${tag.id}`}
                  checked={(tempFilters.tagIds || []).includes(tag.id)}
                  onCheckedChange={() => toggleTagSelection(tag.id)}
                />
                <Label
                  htmlFor={`tag-${tag.id}`}
                  className="text-sm font-normal flex items-center gap-2"
                >
                  {tag.color && (
                    <span
                      className="w-3 h-3 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                  )}
                  {tag.name}
                </Label>
              </div>
            ))}
            {tags.length === 0 && (
              <div className="text-sm text-muted-foreground p-2">
                No tags found. Create tags to filter by them.
              </div>
            )}
          </div>
        </div>
      );

    case "amount":
      return (
        <div className="space-y-4 p-1">
          <div className="grid gap-2">
            <Label htmlFor="filter-amount-min">Min Amount</Label>
            <Input
              id="filter-amount-min"
              type="number"
              value={tempFilters.amountMin ?? ""}
              onChange={(e) =>
                updateFilter(
                  "amountMin",
                  parseMoneyInputNumber(e.target.value),
                )
              }
              placeholder="0.00"
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="filter-amount-max">Max Amount</Label>
            <Input
              id="filter-amount-max"
              type="number"
              value={tempFilters.amountMax ?? ""}
              onChange={(e) =>
                updateFilter(
                  "amountMax",
                  parseMoneyInputNumber(e.target.value),
                )
              }
              placeholder="No limit"
            />
          </div>
        </div>
      );

    case "type":
      return (
        <div className="space-y-2">
          {(
            [
              { id: "income", label: "Income" },
              { id: "expense", label: "Expense" },
              { id: "transfer", label: "Transfer" },
            ] as const
          ).map((type) => (
            <div key={type.id} className="flex items-center space-x-2">
              <Checkbox
                id={`type-${type.id}`}
                checked={tempFilters.type === type.id}
                onCheckedChange={() =>
                  updateFilter(
                    "type",
                    tempFilters.type === type.id ? "all" : type.id,
                  )
                }
              />
              <Label
                htmlFor={`type-${type.id}`}
                className="text-sm font-normal"
              >
                {type.label}
              </Label>
            </div>
          ))}
        </div>
      );

    case "status":
      return (
        <div className="space-y-2">
          {(
            [
              { id: "reviewed", label: "Reviewed" },
              { id: "unreviewed", label: "Needs Review" },
            ] as const
          ).map((status) => (
            <div key={status.id} className="flex items-center space-x-2">
              <Checkbox
                id={`status-${status.id}`}
                checked={tempFilters.reviewed === status.id}
                onCheckedChange={() =>
                  updateFilter(
                    "reviewed",
                    tempFilters.reviewed === status.id ? "all" : status.id,
                  )
                }
              />
              <Label
                htmlFor={`status-${status.id}`}
                className="text-sm font-normal"
              >
                {status.label}
              </Label>
            </div>
          ))}
        </div>
      );

    default:
      return null;
  }
}
