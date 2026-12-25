/**
 * Category select of the transaction detail modal, grouped by category group,
 * with the "View budget" link. Extracted from TransactionDetailModal.
 */

import { Link } from "wouter";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SelectGroup,
  SelectLabel,
} from "@/components/ui/select";
import type { Category } from "@/hooks/useCategories";

interface TransactionDetailCategoryProps {
  categories: Category[];
  categoryId: string;
  onCategoryChange: (categoryId: string) => void;
}

export function TransactionDetailCategory({
  categories,
  categoryId,
  onCategoryChange,
}: TransactionDetailCategoryProps) {
  // Group categories
  const groupedCategories = categories.reduce(
    (acc, cat) => {
      const group = cat.groupName || "Other";
      if (!acc[group]) acc[group] = [];
      acc[group].push(cat);
      return acc;
    },
    {} as Record<string, Category[]>,
  );

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <Label>Category</Label>
        {/* Audit v2 P2: no route drills into a single budget by
            category (see BudgetStatusWidget/DashboardBudgetWidget)
            - link to the Budget page, which lists every category's
            budget. */}
        <Link
          href="/budget"
          className="text-xs text-primary hover:underline"
        >
          View budget
        </Link>
      </div>
      <Select value={categoryId} onValueChange={onCategoryChange}>
        <SelectTrigger aria-label="Category">
          <SelectValue placeholder="Select category" />
        </SelectTrigger>
        <SelectContent className="max-h-[300px]">
          {Object.entries(groupedCategories).map(([group, cats]) => (
            <SelectGroup key={group}>
              <SelectLabel>{group}</SelectLabel>
              {cats.map((cat) => (
                <SelectItem key={cat.id} value={cat.id}>
                  {cat.name}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
