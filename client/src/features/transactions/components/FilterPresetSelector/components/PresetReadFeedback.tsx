import { Button } from "@/components/ui/button";
import { presetReadMessage, type PresetReadControls } from "../../../hooks/useFilterPresets";

export function PresetReadFeedback({ read }: { read: PresetReadControls }) {
  if (read.status === "ready") return null;
  return (
    <div className="space-y-2 text-sm text-muted-foreground">
      <p role="status">{presetReadMessage[read.status]}</p>
      {read.status === "error" && (
        <Button type="button" variant="outline" onClick={read.retry}>Retry saved presets</Button>
      )}
    </div>
  );
}
