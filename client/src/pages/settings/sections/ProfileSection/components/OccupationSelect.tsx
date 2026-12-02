import React, { useState } from "react";
import { Check, ChevronsUpDown, Plus, Info } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { allOccupations, occupationCategories } from "./occupation-options";

interface OccupationSelectProps {
  value?: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
}

export function OccupationSelect({
  value,
  onChange,
  disabled,
}: OccupationSelectProps) {
  const [open, setOpen] = useState(false);
  const [searchValue, setSearchValue] = useState("");

  // Find the label for the current value (either from predefined or custom)
  const currentLabel = value
    ? allOccupations.find((occupation) => occupation.value === value)?.label ||
      value
    : "Select or enter occupation...";

  const handleSelect = (currentValue: string) => {
    onChange(currentValue);
    setOpen(false);
    setSearchValue("");
  };

  const handleCreate = () => {
    if (searchValue && searchValue.trim().length > 0) {
      onChange(searchValue.trim());
      setOpen(false);
      setSearchValue("");
    }
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              role="combobox"
              aria-expanded={open}
              className={cn(
                "w-full min-w-0 justify-between input-glass",
                !value && "text-muted-foreground"
              )}
              disabled={disabled}
            >
              <span className="truncate">{currentLabel}</span>
              <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            className="w-[--radix-popover-trigger-width] p-0"
            align="start"
          >
            <Command shouldFilter={false}>
              <CommandInput
                placeholder="Search occupations..."
                value={searchValue}
                onValueChange={setSearchValue}
              />
              <CommandList className="max-h-[300px]">
                <CommandEmpty className="py-2 px-2">
                  {searchValue && searchValue.trim().length > 0 ? (
                    <>
                      <p className="text-sm text-muted-foreground text-center mb-2">
                        "{searchValue}" not found in list
                      </p>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="w-full"
                        onClick={handleCreate}
                      >
                        <Plus className="mr-2 h-4 w-4" />
                        Add "{searchValue}" as custom occupation
                      </Button>
                    </>
                  ) : (
                    <p className="text-sm text-muted-foreground text-center py-2">
                      No occupations found
                    </p>
                  )}
                </CommandEmpty>
                {occupationCategories.map((category) => {
                  // Filter occupations based on search value
                  const filteredOccupations = searchValue
                    ? category.occupations.filter((occ) =>
                        occ.label
                          .toLowerCase()
                          .includes(searchValue.toLowerCase())
                      )
                    : category.occupations;

                  // Only show category if it has matching occupations
                  if (filteredOccupations.length === 0) return null;

                  return (
                    <CommandGroup
                      key={category.category}
                      heading={category.category}
                    >
                      {filteredOccupations.map((occupation) => (
                        <CommandItem
                          key={occupation.value}
                          value={occupation.label}
                          onSelect={(curVal) => {
                            const match = allOccupations.find(
                              (o) =>
                                o.label.toLowerCase() === curVal.toLowerCase()
                            );
                            handleSelect(match ? match.value : curVal);
                          }}
                        >
                          <Check
                            className={cn(
                              "mr-2 h-4 w-4",
                              value === occupation.value
                                ? "opacity-100"
                                : "opacity-0"
                            )}
                          />
                          {occupation.label}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  );
                })}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-9 w-9 shrink-0"
                aria-label="More information"
              >
                <Info className="h-4 w-4 text-muted-foreground" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right" className="max-w-[280px]">
              <p className="text-sm">
                Can't find your profession? Type it in the search box and click
                "Add as custom occupation" to enter your specific job title.
              </p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    </div>
  );
}
