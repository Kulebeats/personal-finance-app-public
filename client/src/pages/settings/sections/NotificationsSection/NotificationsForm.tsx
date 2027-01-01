import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  indexNotificationPreferences,
  notificationPreferencesKey,
  notificationPreferencesNeedFullRead,
  subscribeNotificationPreferencesRead,
  useNotificationPreferences,
  useUpdateNotificationPreferences,
  type NotificationPreference,
  type UpdateNotificationPreferencesData,
} from "@/hooks/use-settings";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import { NOTIFICATION_CATEGORIES_LEGACY as NOTIFICATION_CATEGORIES } from "@/features/settings/constants/notificationTypes";
import { NotificationToggle } from "./NotificationToggle";
import { captureOperationLifetime } from "@/lib/operation-lifetime";

type Draft = Partial<Pick<NotificationPreference, "inAppEnabled" | "emailEnabled" | "pushEnabled" | "thresholdAmount">>;
type Drafts = Record<string, Draft>;
type DraftField = keyof Draft;
type SubmittedPreferences = UpdateNotificationPreferencesData["preferences"];

const defaultPreference: Required<Draft> = {
  inAppEnabled: true,
  emailEnabled: false,
  pushEnabled: false,
  thresholdAmount: null,
};
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const readOnline = () => onlineManager.isOnline();

function samePreferenceValue(value: Draft[DraftField], baseline: Draft[DraftField]) {
  if (value === baseline) return true;
  if (typeof value !== "string" || typeof baseline !== "string") return false;
  try {
    const amount = new Decimal(value);
    return amount.isFinite() && amount.equals(baseline);
  } catch {
    return false;
  }
}

function clearConfirmedDrafts(drafts: Drafts, confirmed: SubmittedPreferences) {
  const remaining = { ...drafts };
  for (const { notificationType, ...saved } of confirmed) {
    const fields = { ...remaining[notificationType] };
    for (const field of Object.keys(saved) as DraftField[]) {
      if (samePreferenceValue(fields[field], saved[field])) delete fields[field];
    }
    if (Object.keys(fields).length) remaining[notificationType] = fields;
    else delete remaining[notificationType];
  }
  return remaining;
}

export function NotificationsForm() {
  const { data: preferences, isSuccess, isError, fetchStatus, refetch } = useNotificationPreferences();
  const updatePreferences = useUpdateNotificationPreferences();
  const client = useQueryClient();
  const online = useSyncExternalStore(subscribeOnline, readOnline, readOnline);
  const saveStatusId = useId();
  const [drafts, setDrafts] = useState<Drafts>({});
  const [thresholdInput, setThresholdInput] = useState<{ notificationType: string; value: string } | null>(null);
  const [readback, setReadback] = useState<{ rows: NotificationPreference[]; version: number } | null>(null);
  const pendingSave = useRef<SubmittedPreferences | null>(null);
  const readVersion = useRef(0);
  const uncertainWrites = useRef(new Map<string, Map<DraftField, number>>());
  const [waitingForRefresh, setWaitingForRefresh] = useState(
    () => notificationPreferencesNeedFullRead(client),
  );
  useEffect(() => {
    const sync = () => setWaitingForRefresh(notificationPreferencesNeedFullRead(client));
    const unsubscribe = subscribeNotificationPreferencesRead(client, sync);
    sync();
    return unsubscribe;
  }, [client]);
  useEffect(() => client.getQueryCache().subscribe(event => {
    if (event.type !== "updated" || event.query.queryKey.length !== 1 ||
        event.query.queryKey[0] !== notificationPreferencesKey[0]) return;
    if (event.action.type === "fetch") {
      readVersion.current += 1;
      return;
    }
    if (event.action.type !== "success" || event.action.manual || !uncertainWrites.current.size) return;
    const rows = client.getQueryData<NotificationPreference[]>(notificationPreferencesKey);
    if (rows) setReadback({ rows, version: readVersion.current });
  }), [client]);
  useLayoutEffect(() => {
    // Keep the write uncertain until the editor uses the read as its baseline.
    if (!readback || readback.rows !== preferences) return;
    const byType = indexNotificationPreferences(readback.rows);
    if (!byType) return;

    const confirmed: SubmittedPreferences = [];
    for (const [notificationType, fields] of uncertainWrites.current) {
      const baseline = byType.get(notificationType);
      const observed = Object.fromEntries(Array.from(fields).flatMap(([field, failedDuringRead]) => {
        if (failedDuringRead >= readback.version) return [];
        fields.delete(field);
        return [[field, baseline?.[field] ?? defaultPreference[field]]];
      })) as Draft;
      if (Object.keys(observed).length) confirmed.push({ notificationType, ...observed });
      if (!fields.size) uncertainWrites.current.delete(notificationType);
    }
    if (confirmed.length) setDrafts(current => clearConfirmedDrafts(current, confirmed));
  }, [preferences, readback]);

  const saveStatus = !online
    ? "You’re offline. Reconnect to save notification preferences."
    : fetchStatus === "paused" || waitingForRefresh ? "Waiting for notification preferences to refresh before saving." : null;
  const byType = indexNotificationPreferences(preferences);

  function editField<Field extends DraftField>(notificationType: string, field: Field, value: Required<Draft>[Field]) {
    const baseline = byType?.get(notificationType)?.[field] ?? defaultPreference[field];
    const submitted = pendingSave.current?.find(row => row.notificationType === notificationType);
    const uncertain = uncertainWrites.current.get(notificationType)?.has(field);
    // A newer edit may need to compensate for a submitted write with an unknown outcome.
    const reverted = submitted?.[field] === undefined && !uncertain && samePreferenceValue(value, baseline);
    setDrafts(current => {
      const fields = { ...current[notificationType], [field]: value };
      if (reverted) delete fields[field];
      const next = { ...current };
      if (Object.keys(fields).length) next[notificationType] = fields;
      else delete next[notificationType];
      return next;
    });
    return reverted;
  }

  const handleToggle = (notificationType: string, channel: Exclude<DraftField, "thresholdAmount">, value: boolean) => {
    editField(notificationType, channel, value);
  };

  const handleThresholdChange = (notificationType: string, value: string) => {
    const reverted = editField(notificationType, "thresholdAmount", value === "" ? null : value);
    // Keep equivalent text while editing so the decimal input can be typed naturally.
    setThresholdInput(reverted && value !== "" ? { notificationType, value } : null);
  };

  const handleSave = async () => {
    if (!readOnline() || pendingSave.current || updatePreferences.isPending || notificationPreferencesNeedFullRead(client)) return;
    const latest = client.getQueryState<NotificationPreference[]>(notificationPreferencesKey);
    if (latest?.status !== "success" || latest.fetchStatus === "paused") return;
    const latestByType = latest.data === preferences ? byType : indexNotificationPreferences(latest.data);
    if (!latestByType) return;

    const changed = Object.entries(drafts).flatMap(([notificationType, draft]) => {
      const baseline = latestByType.get(notificationType);
      const fields = Object.fromEntries(
        (Object.keys(draft) as DraftField[])
          .filter(field => !samePreferenceValue(draft[field], baseline?.[field] ?? defaultPreference[field]))
          .map(field => [field, draft[field]]),
      ) as Draft;
      return Object.keys(fields).length ? [{ notificationType, ...fields }] : [];
    });
    if (!changed.length) return;

    const operation = captureOperationLifetime();
    pendingSave.current = changed;
    for (const { notificationType, ...submitted } of changed) {
      const uncertain = uncertainWrites.current.get(notificationType);
      if (!uncertain) continue;
      for (const field of Object.keys(submitted) as DraftField[]) uncertain.delete(field);
      if (!uncertain.size) uncertainWrites.current.delete(notificationType);
    }
    try {
      await updatePreferences.mutateAsync({ preferences: changed });
      if (captureOperationLifetime() !== operation) return;
      setDrafts(current => clearConfirmedDrafts(current, changed));
    } catch {
      if (captureOperationLifetime() !== operation) return;
      // Only a complete read started after the failure can settle an uncertain write.
      for (const { notificationType, ...submitted } of changed) {
        const uncertain = uncertainWrites.current.get(notificationType) ?? new Map<DraftField, number>();
        for (const field of Object.keys(submitted) as DraftField[]) uncertain.set(field, readVersion.current);
        uncertainWrites.current.set(notificationType, uncertain);
      }
    } finally {
      pendingSave.current = null;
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
      <div className="space-y-6" onBlur={() => setThresholdInput(null)}>
        {NOTIFICATION_CATEGORIES.map((category) => (
          <div key={category.category} className="space-y-4">
            <h3 className="text-sm font-semibold text-muted-foreground uppercase">
              {category.category}
            </h3>
            <div className="space-y-3">
              {category.notifications.map((notification) => {
                const confirmed = byType.get(notification.type);
                const input = thresholdInput?.notificationType === notification.type &&
                  samePreferenceValue(thresholdInput.value, confirmed?.thresholdAmount ?? null)
                  ? { thresholdAmount: thresholdInput.value }
                  : undefined;
                return (
                  <NotificationToggle
                    key={notification.type}
                    notification={notification}
                    preference={{ ...confirmed, ...input, ...drafts[notification.type], notificationType: notification.type }}
                    onToggle={handleToggle}
                    onThresholdChange={handleThresholdChange}
                  />
                );
              })}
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
