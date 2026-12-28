import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  isHouseholdActionOnline,
  subscribeHouseholdConnectivity,
  useHouseholdActionMutation,
} from "@/hooks/household-action-online";
import { captureOperationLifetime, StaleOperationError, subscribeOperationLifetimeRetirement } from "@/lib/operation-lifetime";
import { useToast } from "@/hooks/use-toast";
import { Loader2 } from "lucide-react";
import { WeeklyRecapFields } from "./WeeklyRecapFields";
import {
  confirmedRecapSettings,
  isCurrentRecapSession,
  recapReadErrorMessage,
  recapReadRefused,
  recapSaveErrorMessage,
  recapSettingsOptions,
  saveRecapSettings,
  SAVE_FILTER,
  SETTINGS_KEY,
  SETTING_FIELDS,
  type WeeklyRecapSettings,
} from "./weeklyRecapPreferences";

export { updateWeeklyRecapSettings } from "./weeklyRecapPreferences";

type RecapDrafts = {
  [K in keyof WeeklyRecapSettings]?: { value: WeeklyRecapSettings[K]; revision: number };
};
type SubmittedDraft = {
  patch: Partial<WeeklyRecapSettings>;
  submitted: RecapDrafts;
};
type RecapSubmission = SubmittedDraft & {
  assertBeforeSend: () => void;
};

function clearConfirmedDrafts(current: RecapDrafts, { patch, submitted }: SubmittedDraft, saved: WeeklyRecapSettings) {
  const remaining = { ...current };
  for (const field of SETTING_FIELDS) {
    if (field in patch && patch[field] === saved[field] && current[field]?.revision === submitted[field]?.revision) {
      delete remaining[field];
    }
  }
  return remaining;
}

export default function WeeklyRecapSection() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [operation] = useState(captureOperationLifetime);
  const currentSession = () => isCurrentRecapSession(operation);
  const active = useSyncExternalStore(subscribeOperationLifetimeRetirement, currentSession, currentSession);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const { data: settings, error: loadError, fetchStatus, refetch } = useQuery({
    ...recapSettingsOptions(operation), enabled: active,
  });
  const pending = useIsMutating(SAVE_FILTER) > 0;
  const paused = fetchStatus === "paused";
  const fieldsDisabled = paused || !!loadError;
  const canSave = active && online && !!settings && !pending && confirmedRecapSettings(queryClient) === settings;

  const [drafts, setDrafts] = useState<RecapDrafts>({});
  const revision = useRef(0);
  const savingPatch = useRef<SubmittedDraft["patch"] | null>(null);
  const readback = useRef<{ draft: SubmittedDraft; started: boolean } | null>(null);
  useLayoutEffect(() => queryClient.getQueryCache().subscribe(event => {
    const pendingRead = readback.current;
    if (!pendingRead || !isCurrentRecapSession(operation) || event.type !== "updated" ||
      event.query.queryKey.length !== 1 || event.query.queryKey[0] !== SETTINGS_KEY[0]) return;
    if (event.action.type === "fetch") pendingRead.started = true;
    if (!pendingRead.started || event.action.type !== "success" || event.action.manual) return;
    const saved = queryClient.getQueryData<WeeklyRecapSettings>(SETTINGS_KEY);
    if (!saved) return;
    readback.current = null;
    setDrafts(current => clearConfirmedDrafts(current, pendingRead.draft, saved));
  }), [operation, queryClient]);
  const edit = <K extends keyof WeeklyRecapSettings>(field: K, value: WeeklyRecapSettings[K]) => {
    if (!mounted.current || !currentSession() || fieldsDisabled) return;
    const current = queryClient.getQueryState<WeeklyRecapSettings>(SETTINGS_KEY);
    const saving = savingPatch.current;
    const savingField = saving ? saving[field] !== undefined : queryClient.isMutating(SAVE_FILTER) > 0;
    const recheckingField = readback.current?.draft.patch[field] !== undefined;
    if (!savingField && !recheckingField && current?.status === "success" && settings?.[field] === value) {
      setDrafts(previous => {
        if (!previous[field]) return previous;
        const remaining = { ...previous };
        delete remaining[field];
        return remaining;
      });
      return;
    }
    const changed = { value, revision: ++revision.current };
    // A pending request may still change this field's saved value.
    setDrafts(current => ({ ...current, [field]: changed }));
  };

  const updateMutation = useHouseholdActionMutation<WeeklyRecapSettings, RecapSubmission>({
    mutationKey: SAVE_FILTER.mutationKey,
    meta: { suppressErrorToast: true },
    mutationFn: (intent, admission) =>
      saveRecapSettings(queryClient, operation, intent.patch, () => {
        admission.assertBeforeSend();
        intent.assertBeforeSend();
      }, () => {
        if (mounted.current && currentSession()) readback.current = { draft: intent, started: false };
      }),
    onSuccess: (saved, intent) => {
      if (!mounted.current || !currentSession()) return;
      setDrafts(current => clearConfirmedDrafts(current, intent, saved));
      toast({
        title: "Settings updated",
        description: "Your submitted weekly recap preferences have been saved.",
      });
    },
    onError: (error) => {
      if (!mounted.current || !currentSession() || error instanceof StaleOperationError) return;
      toast({
        title: "Error",
        description: recapSaveErrorMessage(error),
        variant: "destructive",
      });
    },
  });

  const handleSave = () => {
    if (!settings || !canSave || !mounted.current || !currentSession() || !isHouseholdActionOnline() ||
        queryClient.isMutating(SAVE_FILTER) > 0 || confirmedRecapSettings(queryClient) !== settings) return;
    const patch: Partial<WeeklyRecapSettings> = {};
    const addChanged = <K extends keyof WeeklyRecapSettings>(field: K) => {
      const draft = drafts[field];
      if (draft && draft.value !== settings[field]) patch[field] = draft.value;
    };
    SETTING_FIELDS.forEach(addChanged);
    if (!Object.keys(patch).length) return;
    readback.current = null;
    savingPatch.current = patch;

    const matchesBaseline = (current: WeeklyRecapSettings) =>
      SETTING_FIELDS.every(field => patch[field] === undefined || current[field] === settings[field]);
    let retiredRead = false;
    const unsubscribe = queryClient.getQueryCache().subscribe(({ query, type }) => {
      if (type !== "updated" || query.queryKey.length !== 1 || query.queryKey[0] !== SETTINGS_KEY[0]) return;
      const current = queryClient.getQueryState<WeeklyRecapSettings>(SETTINGS_KEY);
      if (current?.status === "error" || (current?.data && !matchesBaseline(current.data))) retiredRead = true;
    });
    const assertBeforeSend = () => {
      if (!mounted.current || !currentSession()) throw new StaleOperationError();
      const current = confirmedRecapSettings(queryClient);
      if (retiredRead || !current || !matchesBaseline(current)) {
        throw new Error("Check the current weekly recap preferences before saving again.");
      }
    };
    void updateMutation.mutateAsync({ patch, submitted: drafts, assertBeforeSend })
      .catch(() => { /* The mutation reports errors on the form. */ }).finally(() => {
        if (savingPatch.current === patch) savingPatch.current = null;
        unsubscribe();
      });
  };

  const feedback = loadError ? (
    <div className="space-y-2">
      <p role="alert">{recapReadErrorMessage(loadError)}</p>
      <Button type="button" disabled={!online || fetchStatus !== "idle"}
        onClick={() => { if (isHouseholdActionOnline() && currentSession()) void refetch({ cancelRefetch: false }); }}>
        Retry
      </Button>
    </div>
  ) : paused || (!settings && !online) ? (
    <p role="status">Connect to the internet to load weekly recap preferences.</p>
  ) : !settings ? (
    <div role="status" className="flex items-center justify-center gap-2 py-12">
      <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-muted-foreground" />
      Loading weekly recap preferences…
    </div>
  ) : !online ? (
    <p role="status">Connect to the internet to save weekly recap preferences.</p>
  ) : null;

  if (!active) return <p role="status">Weekly recap preferences are unavailable for this session.</p>;
  if (!settings || recapReadRefused(loadError)) {
    return (
      <div className="space-y-4">
        {feedback}
      </div>
    );
  }

  const formData: WeeklyRecapSettings = {
    enabled: drafts.enabled?.value ?? settings.enabled,
    emailEnabled: drafts.emailEnabled?.value ?? settings.emailEnabled,
    dayOfWeek: drafts.dayOfWeek?.value ?? settings.dayOfWeek,
    includeGoals: drafts.includeGoals?.value ?? settings.includeGoals,
    includeRecurring: drafts.includeRecurring?.value ?? settings.includeRecurring,
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Weekly Recap</CardTitle>
          <CardDescription>
            Configure your weekly financial summary preferences
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {feedback}
          <WeeklyRecapFields values={formData} disabled={fieldsDisabled} onChange={edit} />

          {updateMutation.error && !(updateMutation.error instanceof StaleOperationError) && (
            <p role="alert">{recapSaveErrorMessage(updateMutation.error)}</p>
          )}
          <div className="flex justify-end pt-4">
            <Button
              onClick={handleSave}
              disabled={!canSave}
            >
              {pending && (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              )}
              Save Changes
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
