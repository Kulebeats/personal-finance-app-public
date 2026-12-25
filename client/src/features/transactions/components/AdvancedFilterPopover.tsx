import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Filter } from "lucide-react";
import { cn } from "@/lib/utils";
import { useCategories } from "@/hooks/useCategories";
import { useAccounts } from "@/hooks/useAccounts";
import { useTags } from "@/hooks/useTags";
import type { TransactionFilters } from "../types";
import {
  FilterCategoryContent,
  type FilterCategory,
} from "./AdvancedFilterPopover/components/FilterCategoryContent";

interface AdvancedFilterPopoverProps {
  filters: TransactionFilters;
  onChange: (filters: Partial<TransactionFilters>) => void;
  onReset: () => void;
  activeCount: number;
}

const CATEGORIES: { id: FilterCategory; label: string }[] = [
  { id: "categories", label: "Categories" },
  { id: "accounts", label: "Accounts" },
  { id: "tags", label: "Tags" },
  { id: "amount", label: "Amount" },
  { id: "type", label: "Type" },
  { id: "status", label: "Status" },
];

export function AdvancedFilterPopover({
  filters,
  onChange,
  onReset,
  activeCount,
}: AdvancedFilterPopoverProps) {
  const [open, setOpen] = useState(false);
  const [selectedCategory, setSelectedCategory] =
    useState<FilterCategory>("categories");
  const [tempFilters, setTempFilters] = useState<TransactionFilters>(filters);

  // Data hooks
  const { data: categoriesData } = useCategories();
  const { data: accountsData } = useAccounts();
  const { data: tagsData } = useTags();

  const categories = categoriesData?.categories || [];
  const accounts = accountsData || [];
  const tags = tagsData || [];

  // Reset temp filters when popover opens
  useEffect(() => {
    if (open) {
      setTempFilters(filters);
    }
  }, [open, filters]);

  const handleApply = () => {
    onChange(tempFilters);
    setOpen(false);
  };

  const handleClear = () => {
    onReset();
    setOpen(false);
  };

  const updateFilter = <K extends keyof TransactionFilters>(
    key: K,
    value: TransactionFilters[K],
  ) => {
    setTempFilters((prev) => ({ ...prev, [key]: value }));
  };

  const toggleTagSelection = (tagId: string) => {
    const current = tempFilters.tagIds || [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    updateFilter("tagIds", updated);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant={activeCount > 0 ? "secondary" : "outline"}
          size="sm"
          className="h-9"
        >
          <Filter className="mr-2 h-4 w-4" />
          Filters
          {activeCount > 0 && (
            <Badge variant="secondary" className="ml-2 h-5 px-1.5 min-w-5">
              {activeCount}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[600px] p-0" align="start" aria-label="Transaction filters">
        <div className="flex flex-col h-[400px] max-h-[var(--radix-popover-content-available-height)]">
          <div className="flex items-center justify-between px-4 py-3 border-b">
            <h4 className="font-semibold">Filters</h4>
            <span className="text-xs text-muted-foreground">
              {activeCount} filters selected
            </span>
          </div>

          <div className="flex flex-1 min-h-0 overflow-hidden">
            {/* Sidebar */}
            <div
              className="w-1/3 shrink-0 overflow-y-auto border-r bg-muted/30 p-2 space-y-1"
              role="tablist"
              aria-label="Filter categories"
            >
              {CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  role="tab"
                  aria-selected={selectedCategory === cat.id}
                  onClick={() => setSelectedCategory(cat.id)}
                  className={cn(
                    "w-full text-left px-3 py-2 text-sm rounded-md transition-colors max-md:min-h-11",
                    selectedCategory === cat.id
                      ? "bg-card shadow-sm font-medium text-primary"
                      : "text-muted-foreground hover:bg-muted/50",
                  )}
                >
                  {cat.label}
                  {cat.id === "tags" &&
                    (tempFilters.tagIds?.length ?? 0) > 0 && (
                      <Badge variant="secondary" className="ml-2 h-5 px-1.5">
                        {tempFilters.tagIds?.length}
                      </Badge>
                    )}
                </button>
              ))}
            </div>

            {/* Content */}
            <ScrollArea className="flex-1 p-4">
              <FilterCategoryContent
                selectedCategory={selectedCategory}
                tempFilters={tempFilters}
                updateFilter={updateFilter}
                toggleTagSelection={toggleTagSelection}
                categories={categories}
                accounts={accounts}
                tags={tags}
              />
            </ScrollArea>
          </div>

          <div className="flex items-center justify-between px-4 py-3 border-t bg-muted/10">
            <Button variant="ghost" onClick={handleClear} size="sm">
              Clear all
            </Button>
            <div className="flex gap-2">
              <Button
                variant="outline"
                onClick={() => setOpen(false)}
                size="sm"
              >
                Cancel
              </Button>
              <Button onClick={handleApply} size="sm">
                Apply
              </Button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
