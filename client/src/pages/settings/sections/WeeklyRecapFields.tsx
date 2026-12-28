import { Calendar, Mail, Receipt, Target } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { WeeklyRecapSettings } from "./weeklyRecapPreferences";

const DAY_OPTIONS = [
  { value: 0, label: "Sunday" },
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
];

interface WeeklyRecapFieldsProps {
  values: WeeklyRecapSettings;
  disabled: boolean;
  onChange: <K extends keyof WeeklyRecapSettings>(field: K, value: WeeklyRecapSettings[K]) => void;
}

export function WeeklyRecapFields({ values, disabled, onChange }: WeeklyRecapFieldsProps) {
  return (
    <>
      <div className="flex items-center justify-between">
        <div className="space-y-0.5">
          <Label htmlFor="enabled">Enable Weekly Recap</Label>
          <p className="text-sm text-muted-foreground">
            Show weekly financial summaries
          </p>
        </div>
        <Switch
          id="enabled"
          checked={values.enabled}
          disabled={disabled}
          onCheckedChange={(checked) => onChange("enabled", checked)}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="dayOfWeek" className="flex items-center gap-2">
          <Calendar className="w-4 h-4" />
          Recap Day
        </Label>
        <Select
          value={values.dayOfWeek.toString()}
          disabled={disabled}
          onValueChange={(value) => onChange("dayOfWeek", parseInt(value, 10))}
        >
          <SelectTrigger id="dayOfWeek">
            <SelectValue placeholder="Select day" />
          </SelectTrigger>
          <SelectContent>
            {DAY_OPTIONS.map((day) => (
              <SelectItem key={day.value} value={day.value.toString()}>
                {day.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          Your recap email goes out on this day, by your household&apos;s time zone,
          from 09:00 UTC, and covers the seven days before it.
        </p>
      </div>

      <div className="flex items-center justify-between">
        <div className="space-y-0.5">
          <Label htmlFor="emailEnabled" className="flex items-center gap-2">
            <Mail className="w-4 h-4" />
            Email Digest
          </Label>
          <p className="text-sm text-muted-foreground">
            Receive weekly recap via email
          </p>
        </div>
        <Switch
          id="emailEnabled"
          checked={values.emailEnabled}
          disabled={disabled}
          onCheckedChange={(checked) => onChange("emailEnabled", checked)}
        />
      </div>

      <div className="flex items-center justify-between">
        <div className="space-y-0.5">
          <Label htmlFor="includeGoals" className="flex items-center gap-2">
            <Target className="w-4 h-4" />
            Include Goals Progress
          </Label>
          <p className="text-sm text-muted-foreground">
            Show goal progress in recap
          </p>
        </div>
        <Switch
          id="includeGoals"
          checked={values.includeGoals}
          disabled={disabled}
          onCheckedChange={(checked) => onChange("includeGoals", checked)}
        />
      </div>

      <div className="flex items-center justify-between">
        <div className="space-y-0.5">
          <Label htmlFor="includeRecurring" className="flex items-center gap-2">
            <Receipt className="w-4 h-4" />
            Include Upcoming Bills
          </Label>
          <p className="text-sm text-muted-foreground">
            Show recurring transactions in recap
          </p>
        </div>
        <Switch
          id="includeRecurring"
          checked={values.includeRecurring}
          disabled={disabled}
          onCheckedChange={(checked) => onChange("includeRecurring", checked)}
        />
      </div>
    </>
  );
}
