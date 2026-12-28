import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { useEmailPasswordCard } from "./EmailPasswordCard/useEmailPasswordCard";
import { EmailSection } from "./EmailPasswordCard/components/EmailSection";
import { PasswordSection } from "./EmailPasswordCard/components/PasswordSection";

export function EmailPasswordCard() {
  const form = useEmailPasswordCard();
  const { emailStatus, emailReadPaused, emailReadFetching, keepEmailDraft, retryEmailRead } = form;

  return (
    <SettingsCard
      title="Email & Password"
      description="Manage your login credentials"
    >
      <div className="space-y-6">
        {(emailStatus || keepEmailDraft) && <EmailSection form={form} />}
        {!emailStatus && (
          <div className="space-y-2">
            {emailReadPaused || emailReadFetching ? (
              <p role="status" className="text-sm text-muted-foreground">
                {emailReadPaused ? "Waiting for a connection to load email status." : "Loading email status…"}
              </p>
            ) : (
              <>
                <p role="alert" className="text-sm text-destructive">Email status could not be loaded.</p>
                <Button type="button" variant="outline" size="sm" onClick={retryEmailRead}>
                  Retry loading email status
                </Button>
              </>
            )}
          </div>
        )}

        <div className="border-t border-border" />

        <PasswordSection form={form} />
      </div>
    </SettingsCard>
  );
}
