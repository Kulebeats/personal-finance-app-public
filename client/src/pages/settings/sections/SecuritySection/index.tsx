import React, { Suspense } from "react";
import { ErrorBoundary } from "@/features/settings/components/ErrorBoundary";
import { LoadingSection } from "@/features/settings/components/LoadingSection";
import { useMfaStatus } from "@/hooks/useSecurity";
import { SecurityHeader } from "./components/SecurityHeader";
import { MfaWarningBanner } from "./components/MfaWarningBanner";
import { EmailPasswordCard } from "./components/EmailPasswordCard";
import { SessionsCard } from "./components/SessionsCard";
import { MfaCard } from "./components/mfa/MfaCard";
import { useMfaOnline } from "./components/mfa/MfaActionDialog";
import { LoginHistoryCard } from "./components/LoginHistoryCard";
import { PersonalDataExportCard } from "./components/PersonalDataExportCard";
import { DeleteAccountCard } from "./components/DeleteAccountCard";

export default function SecuritySection() {
  const { data: mfaStatus, isSuccess, fetchStatus } = useMfaStatus();
  const isOnline = useMfaOnline();

  return (
    <ErrorBoundary sectionName="Security">
      <Suspense fallback={<LoadingSection variant="form" />}>
        <div className="space-y-6">
          <SecurityHeader />
          {isOnline && isSuccess && fetchStatus === "idle" && mfaStatus?.mfaEnabled === true && mfaStatus.lowCodesWarning === true && (
            <MfaWarningBanner
              backupCodesRemaining={mfaStatus.backupCodesRemaining}
            />
          )}
          <EmailPasswordCard />
          <MfaCard />
          <SessionsCard />
          <LoginHistoryCard />
          <PersonalDataExportCard />
          <DeleteAccountCard />
        </div>
      </Suspense>
    </ErrorBoundary>
  );
}
