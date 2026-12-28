import {
  useAIConsent,
  useUpdateAIConsent,
} from "@/hooks/use-settings";
import { useUserPreferenceDraft } from "@/hooks/use-user-preference-draft";
import { Button } from "@/components/ui/button";
import { userErrorMessage } from "@/lib/errorCopy";
import { LoadingSection } from "@/features/settings/components/LoadingSection";
import { ConsentAuthorityFeedback, useConsentAuthority } from "@/features/ai/components/ConsentAuthority";
import { TransactionEntryCard } from "./components/TransactionEntryCard";
import { ImportBehaviorCard } from "./components/ImportBehaviorCard";
import { ReceiptScanningCard } from "./components/ReceiptScanningCard";
import { AIFeaturesCard } from "./components/AIFeaturesCard";

export default function PreferencesSection() {
  const {
    data: preferences, isLoading: isLoadingPrefs, fetchStatus, error, refetch,
    update, save, pending, saveError, hasChanges, canSave, online,
  } = useUserPreferenceDraft();
  const aiConsent = useAIConsent();
  const offline = online === false;
  const pausedRead = !preferences && (offline || fetchStatus === "paused");
  const showSaveStatus = pending || !!saveError;
  const readFeedback = (
    <div className="space-y-2">
      {pausedRead ? <p role="status">{showSaveStatus ? "Reconnect to check your saved preferences." : "Reconnect to load your personal preferences."}</p>
        : <p role={saveError ? "status" : "alert"}>Personal preferences could not be loaded. {userErrorMessage(error, "Try again in a moment.")}</p>}
      <Button disabled={offline || fetchStatus !== "idle"} onClick={() => { void refetch({ cancelRefetch: false }); }}>
        Retry Loading Preferences
      </Button>
    </div>
  );
  const saveControls = (
    <div>
      <Button disabled={pending || !hasChanges || !canSave} onClick={() => { void save(); }}>
        {pending ? "Saving…" : saveError ? "Retry Save" : "Save Preferences"}
      </Button>
      {saveError && <p role="alert">{saveError}</p>}
    </div>
  );

  if (!preferences || error) {
    if (isLoadingPrefs && !pausedRead && !showSaveStatus) return <LoadingSection variant="card" />;
    return (
      <div className="space-y-4">
        {fetchStatus === "fetching" && !pausedRead && showSaveStatus
          ? <p role="status">Checking saved preferences…</p> : readFeedback}
        {showSaveStatus && saveControls}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold tracking-tight">Preferences</h2>
        <p className="text-muted-foreground">
          Manage your workflow preferences for manual entry, imports, and
          automation.
        </p>
      </div>

      {offline && <p role="status">You’re offline. Reconnect to save your changes.</p>}
      <div className="grid gap-6">
        <TransactionEntryCard
          preferences={preferences}
          onUpdate={update}
        />
        <ImportBehaviorCard
          preferences={preferences}
          onUpdate={update}
        />
        <ReceiptScanningCard
          preferences={preferences}
          onUpdate={update}
        />
        {saveControls}
        <HouseholdAISettings consent={aiConsent} />
      </div>
    </div>
  );
}

function HouseholdAISettings({ consent }: { consent: ReturnType<typeof useAIConsent> }) {
  const authority = useConsentAuthority();
  const failed = consent.isError || !!consent.error;
  const waiting = consent.isPending || consent.isFetching || consent.fetchStatus === "paused";
  const preferences = !failed && !waiting && authority.role ? consent.data : undefined;
  const update = useUpdateAIConsent({ consent: preferences, profileId: authority.profileId, member: authority.member });
  const online = update.online !== false;

  return (
    <AIFeaturesCard preferences={online ? preferences : undefined} onUpdate={authority.canManage ? update.mutate : undefined}
      disabled={!online || update.isPending}>
      {!online && <p role="status">Connect to the internet to change AI consent.</p>}
      {failed ? (
        <div className="flex flex-wrap items-baseline gap-2">
          <span role="status">AI consent could not be loaded.</span>
          <Button type="button" variant="outline" size="sm"
            disabled={!online || consent.isFetching || consent.fetchStatus === "paused"}
            onClick={() => { void consent.refetch({ cancelRefetch: false }); }}>
            Retry loading AI consent
          </Button>
        </div>
      ) : online && waiting ? <p role="status">Checking AI consent…</p>
        : online && !consent.data && <p role="status">AI consent is unavailable.</p>}
      <ConsentAuthorityFeedback authority={authority} online={online} />
      {update.isPending && <p role="status">Saving AI consent…</p>}
    </AIFeaturesCard>
  );
}
