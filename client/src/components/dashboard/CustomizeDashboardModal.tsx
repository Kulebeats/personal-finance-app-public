import { useId, useRef } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import type { DashboardWidgetConfig } from "@shared/schema";

export type WidgetConfig = DashboardWidgetConfig;

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  widgets: WidgetConfig[];
  onToggleWidget: (id: string) => void;
};

function WidgetSwitchRow({ widget, onToggleWidget }: { widget: WidgetConfig; onToggleWidget: Props["onToggleWidget"] }) {
  const switchId = useId();
  return (
    <div className="relative min-w-0 rounded-lg border border-border bg-muted/10 hover:bg-muted/20 transition-colors">
      <label
        htmlFor={switchId}
        className="block min-h-11 min-w-0 cursor-pointer py-3 pl-3 pr-16 text-sm font-medium leading-5 [overflow-wrap:anywhere]"
      >
        {widget.label}
      </label>
      <Switch
        id={switchId}
        aria-label={widget.label}
        checked={widget.enabled}
        onCheckedChange={() => onToggleWidget(widget.id)}
        className="absolute right-3 top-1/2 -translate-y-1/2"
      />
    </div>
  );
}

export function CustomizeDashboardModal({ open, onOpenChange, widgets, onToggleWidget }: Props) {
  const opener = useRef<HTMLElement | null>(null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="grid-cols-1 border-border bg-card sm:max-w-[600px]"
        onOpenAutoFocus={() => {
          const focused = document.activeElement;
          opener.current = focused instanceof HTMLElement && focused !== document.body ? focused : null;
        }}
        onCloseAutoFocus={event => {
          const target = opener.current;
          opener.current = null;
          if (!target?.isConnected) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <DialogHeader className="min-w-0 pr-10 text-left sm:pr-8">
          <DialogTitle className="text-xl font-bold leading-tight">Customize dashboard</DialogTitle>
          <DialogDescription>
            Select the widgets you want to see on your dashboard
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-w-0 grid-cols-1 gap-3 py-2 sm:grid-cols-2">
          {widgets.map((widget) => (
            <WidgetSwitchRow key={widget.id} widget={widget} onToggleWidget={onToggleWidget} />
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
