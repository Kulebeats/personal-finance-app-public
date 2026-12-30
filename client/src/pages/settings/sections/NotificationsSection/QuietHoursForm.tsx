import { useId, useState, useSyncExternalStore, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { TIMEZONES } from "@/data/timezones";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { mobileSwitchTarget } from "./mobileSwitchTarget";
import { isTimeOfDay, sameQuietHours, useQuietHours, useSaveQuietHours, type QuietHours } from "./useQuietHours";

const listedZones = new Set(TIMEZONES.map(zone => zone.value));

/** What still differs from the saved hours. A choice that is already saved, or was changed back, is dropped. */
function unsavedOnly(draft: Partial<QuietHours>, saved: QuietHours): Partial<QuietHours> {
  const unsaved = { ...draft };
  for (const field of Object.keys(draft) as Array<keyof QuietHours>) {
    if (draft[field] === saved[field]) delete unsaved[field];
  }
  return unsaved;
}

function timeProblem({ startTime, endTime }: QuietHours) {
  if (!isTimeOfDay(startTime) || !isTimeOfDay(endTime)) return "Enter a start time and an end time.";
  return startTime === endTime ? "The start and end times must be different." : null;
}

export function QuietHoursForm() {
  const { data: saved, isError, fetchStatus, refetch } = useQuietHours();
  const { save, isSaving } = useSaveQuietHours();
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const [draft, setDraft] = useState<Partial<QuietHours>>({});
  const id = useId();
  const paused = !online || fetchStatus === "paused";

  const readFailure = isError && (
    <div className="space-y-2">
      <p role="alert" className="text-sm text-destructive">Your saved quiet hours could not be loaded.</p>
      <Button
        type="button" variant="outline" size="sm" disabled={paused || fetchStatus !== "idle"}
        onClick={() => { void refetch({ cancelRefetch: false }); }}
      >
        Retry loading quiet hours
      </Button>
    </div>
  );

  if (!saved) {
    return (
      <SettingsCard title="Quiet Hours">
        <div className="space-y-3">
          {paused ? (
            <p role="status" className="text-sm text-muted-foreground">Connect to the internet to load your quiet hours.</p>
          ) : (!isError || fetchStatus === "fetching") && (
            <p role="status" className="text-sm text-muted-foreground">Loading quiet hours…</p>
          )}
          {readFailure}
        </div>
      </SettingsCard>
    );
  }

  const unsaved = unsavedOnly(draft, saved);
  // Forget those choices, so a later change on another device is not hidden behind them.
  if (!isSaving && Object.keys(unsaved).length !== Object.keys(draft).length) setDraft(unsaved);
  const values: QuietHours = { ...saved, ...draft };
  const problem = timeProblem(values);
  const changed = !sameQuietHours(values, saved);
  const canSave = changed && !problem && !paused && !isError && fetchStatus === "idle" && !isSaving;
  const change = (fields: Partial<QuietHours>) => setDraft(current => ({ ...current, ...fields }));
  // A saved zone outside the list stays selectable, so saving other fields never replaces it.
  const unlistedZones = [...new Set([saved.timezone, values.timezone])].filter(zone => !listedZones.has(zone));

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (canSave && await save(values, saved)) setDraft({});
  };

  return (
    <SettingsCard
      title="Quiet Hours"
      description="Email and push notifications are not sent during these hours. In-app notifications still appear."
    >
      <form onSubmit={event => { void handleSubmit(event); }} className="space-y-4">
        <div role="group" aria-label="Quiet hours" className="flex min-h-11 items-center gap-3">
          <Switch
            id={`${id}-enabled`} className={mobileSwitchTarget} checked={values.enabled} disabled={isSaving}
            onCheckedChange={enabled => change({ enabled })}
          />
          <Label htmlFor={`${id}-enabled`}>Use quiet hours</Label>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor={`${id}-start`}>Start time</Label>
            <Input
              id={`${id}-start`} type="time" value={values.startTime} disabled={isSaving}
              onChange={event => change({ startTime: event.target.value })}
              aria-invalid={!!problem || undefined} aria-describedby={problem ? `${id}-problem` : undefined}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-end`}>End time</Label>
            <Input
              id={`${id}-end`} type="time" value={values.endTime} disabled={isSaving}
              onChange={event => change({ endTime: event.target.value })}
              aria-invalid={!!problem || undefined} aria-describedby={problem ? `${id}-problem` : undefined}
            />
          </div>
        </div>
        {problem ? (
          <p id={`${id}-problem`} role="alert" className="text-sm text-destructive">{problem}</p>
        ) : values.startTime > values.endTime && (
          <p className="text-sm text-muted-foreground">These hours run overnight and end the next day.</p>
        )}

        <div className="space-y-2">
          <Label htmlFor={`${id}-zone`}>Time zone for quiet hours</Label>
          <Select value={values.timezone} onValueChange={timezone => change({ timezone })} disabled={isSaving}>
            <SelectTrigger id={`${id}-zone`} aria-describedby={`${id}-zone-note`}><SelectValue /></SelectTrigger>
            <SelectContent className="max-h-[300px]">
              {TIMEZONES.map(zone => <SelectItem key={zone.value} value={zone.value}>{zone.label}</SelectItem>)}
              {unlistedZones.map(zone => <SelectItem key={zone} value={zone}>{zone}</SelectItem>)}
            </SelectContent>
          </Select>
          <p id={`${id}-zone-note`} className="text-xs text-muted-foreground">
            The start and end times use this zone. Changing your profile or household time zone does not change it.
          </p>
        </div>

        {readFailure}
        {paused && (
          <p role="status" className="text-sm text-muted-foreground">You’re offline. Reconnect to save your quiet hours.</p>
        )}
        <Button type="submit" className="w-full" disabled={!canSave} aria-busy={isSaving}>
          {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
          {isSaving ? "Saving…" : "Save quiet hours"}
        </Button>
      </form>
    </SettingsCard>
  );
}
