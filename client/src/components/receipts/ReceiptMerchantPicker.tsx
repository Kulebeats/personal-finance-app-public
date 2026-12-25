import { useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "../ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/command";
import { FormControl } from "../ui/form";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { cn } from "@/lib/utils";
import { useMerchants } from "../../hooks/use-settings";

/** The longest name a transaction and a scanned receipt can hold. */
export const MAX_MERCHANT_NAME_LENGTH = 255;

interface ReceiptMerchantPickerProps {
  value: string;
  /** The name the scanner read, offered as it stands. */
  scannedName?: string;
  onChange: (name: string) => void;
}

const isSameName = (first: string, second: string) => first.toLowerCase() === second.toLowerCase();

/** The receipt's merchant: the scanned name, a saved merchant, or a name typed in when the scan got it wrong. */
export function ReceiptMerchantPicker({ value, scannedName, onChange }: ReceiptMerchantPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const { data: merchants = [], isLoading } = useMerchants();

  const isSaved = (name: string) => merchants.some((merchant) => isSameName(merchant.name, name));
  const newScannedName = scannedName && !isSaved(scannedName) ? scannedName : null;
  const typedName = search.trim();
  const canUseTypedName = typedName !== "" && !isSaved(typedName)
    && !(newScannedName && isSameName(newScannedName, typedName));

  const handleOpenChange = (isOpen: boolean) => {
    setOpen(isOpen);
    if (!isOpen) setSearch("");
  };
  const choose = (name: string) => {
    onChange(name);
    handleOpenChange(false);
  };
  const tick = (name: string) => (
    <Check className={cn("mr-2 h-4 w-4", value === name ? "opacity-100" : "opacity-0")} aria-hidden="true" />
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <FormControl>
          <Button
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className={cn("w-full justify-between font-normal max-md:min-h-11", !value && "text-muted-foreground")}
          >
            <span className="truncate">{value || "Select merchant..."}</span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" aria-hidden="true" />
          </Button>
        </FormControl>
      </PopoverTrigger>
      <PopoverContent className="w-[300px] p-0" align="start">
        <Command>
          <CommandInput
            placeholder="Search or type a name..."
            value={search}
            onValueChange={setSearch}
            maxLength={MAX_MERCHANT_NAME_LENGTH}
          />
          <CommandList>
            <CommandEmpty>{isLoading ? "Loading..." : "Type the merchant's name."}</CommandEmpty>
            {canUseTypedName && (
              <CommandGroup heading="New merchant name" forceMount>
                <CommandItem forceMount value={typedName} onSelect={() => choose(typedName)}>
                  {tick(typedName)}
                  <span className="break-words min-w-0">Use "{typedName}"</span>
                </CommandItem>
              </CommandGroup>
            )}
            {newScannedName && (
              <CommandGroup heading="From Receipt">
                <CommandItem value={newScannedName} onSelect={() => choose(newScannedName)}>
                  {tick(newScannedName)}
                  {newScannedName}
                  <span className="ml-auto text-xs text-muted-foreground">New</span>
                </CommandItem>
              </CommandGroup>
            )}
            <CommandGroup heading="Existing Merchants">
              {merchants.map((merchant) => (
                <CommandItem key={merchant.id} value={merchant.name} onSelect={() => choose(merchant.name)}>
                  {tick(merchant.name)}
                  {merchant.name}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
