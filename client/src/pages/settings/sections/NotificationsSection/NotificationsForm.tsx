import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  useNotificationPreferences,
  useUpdateNotificationPreferences,
  type NotificationPreference,
} from "@/hooks/use-settings";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import { NOTIFICATION_CATEGORIES_LEGACY as NOTIFICATION_CATEGORIES } from "@/features/settings/constants/notificationTypes";
import { NotificationToggle } from "./NotificationToggle";
import { captureOperationLifetime } from "@/lib/operation-lifetime";

type Draft = Partial<Pick<NotificationPreference, "inAppEnabled" | "emailEnabled" | "pushEnabled" | "thresholdAmount">>;
type Drafts = Record<string, Draft>;

const defaultPreference: Required<Draft> = {
  inAppEnabled: true,
  emailEnabled: false,
  pushEnabled: false,
  thresholdAmount: null,
};
const thresholdPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const notificationPreferencesKey = ["notificationPreferences"] as const;
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const readOnline = () => onlineManager.isOnline();

function indexPreferences(preferences: NotificationPreference[] | undefined) {
  if (!Array.isArray(preferences)) return null;
  const byType = new Map<string, NotificationPreference>();
  for (const preference of preferences) {
    if (!preference || typeof preference.notificationType !== "string" || !preference.notificationType.trim()) return null;
    const { inAppEnabled, emailEnabled, pushEnabled, thresholdAmount } = preference;
    // Persisted channel columns allow null on older rows.
    if (![inAppEnabled, emailEnabled, pushEnabled].every(value => value === null || typeof value === "boolean")) return null;
    if (thresholdAmount !== null && (typeof thresholdAmount !== "string" || !thresholdPattern.test(thresholdAmount))) return null;
    byType.set(preference.notificationType, preference);
  }
  return byType;
}

export function NotificationsForm() {
  const { data: preferences, isSuccess, isError, fetchStatus, refetch } = useNotificationPreferences();
  const updatePreferences = useUpdateNotificationPreferences();
  const client = useQueryClient();
  const online = useSyncExternalStore(subscribeOnline, readOnline, readOnline);
  const saveStatusId = useId();
  const [drafts, setDrafts] = useState<Drafts>({});
  const [waitingForRefresh, setWaitingForRefresh] = useState(false);
  const pausedRefresh = useRef(false);
  useEffect(() => {
    const sync = () => {
      const status = client.getQueryState(notificationPreferencesKey)?.fetchStatus;
      // A resumed GET can expose cached success. Keep the pause recorded until the read settles.
      const paused = status === "paused";
      if (status === "fetching" || pausedRefresh.current === paused) return;
      pausedRefresh.current = paused;
      setWaitingForRefresh(paused);
    };
    const unsubscribe = client.getQueryCache().subscribe(({ type, query }) => {
      if ((type === "updated" || type === "removed") &&
        query.queryKey.length === 1 && query.queryKey[0] === notificationPreferencesKey[0]) sync();
    });
    sync();
    return unsubscribe;
  }, [client]);

  const saveStatus = !online
    ? "You’re offline. Reconnect to save notification preferences."
    : fetchStatus === "paused" || waitingForRefresh ? "Waiting for notification preferences to refresh before saving." : null;
  const byType = indexPreferences(preferences);

  const handleToggle = (
    notificationType: string,
    channel: "inAppEnabled" | "emailEnabled" | "pushEnabled",
    value: boolean
  ) => {
    setDrafts(prev => ({
      ...prev,
      [notificationType]: { ...prev[notificationType], [channel]: value },
    }));
  };

  const handleThresholdChange = (notificationType: string, value: string) => {
    setDrafts(prev => ({
      ...prev,
      [notificationType]: { ...prev[notificationType], thresholdAmount: value === "" ? null : value },
    }));
  };

  const handleSave = async () => {
    if (!readOnline() || pausedRefresh.current || updatePreferences.isPending) return;
    const latest = client.getQueryState<NotificationPreference[]>(notificationPreferencesKey);
    if (latest?.status !== "success" || latest.fetchStatus === "paused") return;
    const latestByType = latest.data === preferences ? byType : indexPreferences(latest.data);
    if (!latestByType) return;

    const changed = Object.entries(drafts).flatMap(([notificationType, draft]) => {
      const baseline = latestByType.get(notificationType) ?? defaultPreference;
      const fields = Object.fromEntries(
        (Object.keys(draft) as Array<keyof Draft>)
          .filter(field => draft[field] !== baseline[field])
          .map(field => [field, draft[field]]),
      ) as Draft;
      return Object.keys(fields).length ? [{ notificationType, ...fields }] : [];
    });
    if (!changed.length) return;

    const operation = captureOperationLifetime();
    try {
      await updatePreferences.mutateAsync({ preferences: changed });
      if (captureOperationLifetime() !== operation) return;
      setDrafts(current => {
        const remaining: Drafts = {};
        for (const [notificationType, draft] of Object.entries(current)) {
          const saved = changed.find(pref => pref.notificationType === notificationType);
          const fields = { ...draft };
          if (saved) {
            for (const field of Object.keys(saved) as Array<keyof Draft | "notificationType">) {
              if (field === "notificationType") continue;
              if (fields[field] === saved[field]) delete fields[field];
            }
          }
          if (Object.keys(fields).length) remaining[notificationType] = fields;
        }
        return remaining;
      });
    } catch {
      // The query client reports the failure. Keep the draft for retry.
    }
  };

  if (!isSuccess || !byType) {
    const failed = isError || isSuccess;
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-8">
        {fetchStatus === "paused" ? (
          <p role="status" className="text-sm text-muted-foreground">
            Waiting for a connection to load notification preferences.
          </p>
        ) : (!failed || fetchStatus === "fetching") && (
          <div role="status">
            <Loader2 aria-hidden="true" className="w-6 h-6 animate-spin text-muted-foreground" />
            <span className="sr-only">Loading notification preferences</span>
          </div>
        )}
        {failed && (
          <>
            <p role="alert" className="text-sm text-destructive">Failed to load notification preferences</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={fetchStatus !== "idle"}
              onClick={() => { void refetch({ cancelRefetch: false }); }}
            >
              Try Again
            </Button>
          </>
        )}
      </div>
    );
  }

  return (
    <SettingsCard
      title="Notification Preferences"
      description="Choose how you want to be notified"
    >
      <div className="space-y-6">
        {NOTIFICATION_CATEGORIES.map((category) => (
          <div key={category.category} className="space-y-4">
            <h3 className="text-sm font-semibold text-muted-foreground uppercase">
              {category.category}
            </h3>
            <div className="space-y-3">
              {category.notifications.map((notification) => (
                <NotificationToggle
                  key={notification.type}
                  notification={notification}
                  preference={{ ...byType.get(notification.type), ...drafts[notification.type], notificationType: notification.type }}
                  onToggle={handleToggle}
                  onThresholdChange={handleThresholdChange}
                />
              ))}
            </div>
          </div>
        ))}

        <div className="space-y-2 pt-4">
          {saveStatus && (
            <p id={saveStatusId} role="status" className="text-sm text-muted-foreground">{saveStatus}</p>
          )}
          <Button
            onClick={handleSave}
            className="w-full bg-rose-400 hover:bg-rose-500 text-white font-medium h-10"
            disabled={!!saveStatus || updatePreferences.isPending}
            aria-label="Save notification preferences"
            aria-describedby={saveStatus ? saveStatusId : undefined}
          >
            {updatePreferences.isPending ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Saving...
              </>
            ) : (
              "Save Preferences"
            )}
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}
