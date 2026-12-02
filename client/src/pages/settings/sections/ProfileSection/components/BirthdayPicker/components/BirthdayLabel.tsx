import type React from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Info } from "lucide-react";
import { Label } from "@/components/ui/label";

interface BirthdayLabelProps {
  tooltip?: string | React.ReactNode;
}

/** "Date of Birth" label with its optional info tooltip. Extracted unchanged from BirthdayPicker. */
export function BirthdayLabel({ tooltip }: BirthdayLabelProps) {
  return (
    <div className="flex items-center gap-1.5 mb-1.5 relative w-fit">
      <Label className="text-xs font-semibold text-muted-foreground uppercase">
        Date of Birth
      </Label>
      {tooltip && (
        <TooltipProvider>
          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <div
                className="inline-flex items-center justify-center text-muted-foreground/50 hover:text-blue-500 transition-colors cursor-help opacity-0 group-hover:opacity-100 focus-within:opacity-100 max-md:h-11 max-md:w-11 max-md:opacity-100"
                role="button"
                tabIndex={0}
                aria-label="More information"
              >
                <Info className="w-3.5 h-3.5" />
              </div>
            </TooltipTrigger>
            <TooltipContent
              side="right"
              className="max-w-[300px] bg-popover text-popover-foreground border-border"
            >
              <div className="text-sm">{tooltip}</div>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
    </div>
  );
}
