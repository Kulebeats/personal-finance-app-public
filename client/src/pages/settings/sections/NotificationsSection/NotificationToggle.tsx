import { useId } from "react";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { NotificationTypeLocal } from "@/features/settings/constants/notificationTypes";

/**
 * Preference data passed to toggle component
 * Can be full NotificationPreference from API or partial local state
 */
interface NotificationPreferenceData {
  notificationType: string;
  inAppEnabled?: boolean;
  emailEnabled?: boolean;
  pushEnabled?: boolean;
  thresholdAmount?: string | null;
}

interface NotificationToggleProps {
  notification: NotificationTypeLocal;
  preference?: NotificationPreferenceData;
  onToggle: (
    type: string,
    channel: "inAppEnabled" | "emailEnabled" | "pushEnabled",
    value: boolean
  ) => void;
  onThresholdChange: (type: string, value: string) => void;
}

// Below md, keep the 36 x 20 track centered inside the 44 x 44 switch button.
const mobileSwitchTarget = [
  "max-md:relative max-md:h-11 max-md:w-11 max-md:justify-center max-md:shadow-none",
  "max-md:data-[state=checked]:bg-transparent max-md:data-[state=unchecked]:bg-transparent",
  "max-md:before:pointer-events-none max-md:before:absolute max-md:before:inset-0 max-md:before:m-auto",
  "max-md:before:h-5 max-md:before:w-9 max-md:before:rounded-full max-md:before:shadow-sm max-md:before:transition-colors",
  "max-md:data-[state=checked]:before:bg-primary max-md:data-[state=unchecked]:before:bg-input",
  "max-md:[&>span]:relative max-md:[&>span[data-state=checked]]:translate-x-2 max-md:[&>span[data-state=unchecked]]:-translate-x-2",
].join(" ");

export function NotificationToggle({
  notification,
  preference,
  onToggle,
  onThresholdChange,
}: NotificationToggleProps) {
  const id = useId();
  const inAppEnabled = preference?.inAppEnabled ?? true;
  const emailEnabled = preference?.emailEnabled ?? false;
  const pushEnabled = preference?.pushEnabled ?? false;
  const thresholdAmount = preference?.thresholdAmount ?? "";

  return (
    <div role="group" aria-labelledby={`${id}-title`} className="p-4 border border-border rounded-lg bg-card space-y-3">
      <div>
        <h4 id={`${id}-title`} className="text-sm font-medium">{notification.label}</h4>
        <p className="text-xs text-muted-foreground">
          {notification.description}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="flex items-center gap-2">
          <Switch
            id={`${id}-in-app`}
            className={mobileSwitchTarget}
            checked={inAppEnabled}
            onCheckedChange={(checked) =>
              onToggle(notification.type, "inAppEnabled", checked)
            }
            aria-label={`Enable ${notification.label} in-app notifications`}
          />
          <Label htmlFor={`${id}-in-app`} className="cursor-pointer whitespace-nowrap text-xs">In-App</Label>
        </div>

        <div className="flex items-center gap-2">
          <Switch
            id={`${id}-email`}
            className={mobileSwitchTarget}
            checked={emailEnabled}
            onCheckedChange={(checked) =>
              onToggle(notification.type, "emailEnabled", checked)
            }
            aria-label={`Enable ${notification.label} email notifications`}
          />
          <Label htmlFor={`${id}-email`} className="cursor-pointer whitespace-nowrap text-xs">Email</Label>
        </div>

        <div className="flex items-center gap-2">
          <Switch
            id={`${id}-push`}
            className={mobileSwitchTarget}
            checked={pushEnabled}
            onCheckedChange={(checked) =>
              onToggle(notification.type, "pushEnabled", checked)
            }
            aria-label={`Enable ${notification.label} push notifications`}
          />
          <Label htmlFor={`${id}-push`} className="cursor-pointer whitespace-nowrap text-xs">Push</Label>
        </div>
      </div>

      {notification.hasThreshold && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-threshold`} className="text-xs">{notification.thresholdLabel}</Label>
          <Input
            id={`${id}-threshold`}
            type="number"
            value={thresholdAmount}
            onChange={(e) =>
              onThresholdChange(notification.type, e.target.value)
            }
            placeholder="Enter amount"
            className="max-w-xs"
            aria-label={`${notification.thresholdLabel} for ${notification.label}`}
          />
        </div>
      )}
    </div>
  );
}
