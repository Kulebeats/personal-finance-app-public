import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Skeleton } from "@/components/ui/skeleton";
import { useEmailPasswordCard } from "./EmailPasswordCard/useEmailPasswordCard";
import { EmailSection } from "./EmailPasswordCard/components/EmailSection";
import { PasswordSection } from "./EmailPasswordCard/components/PasswordSection";

export function EmailPasswordCard() {
  const form = useEmailPasswordCard();
  const { isLoading } = form;

  if (isLoading) {
    return (
      <SettingsCard
        title="Email & Password"
        description="Manage your login credentials"
      >
        <div className="space-y-4">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      </SettingsCard>
    );
  }

  return (
    <SettingsCard
      title="Email & Password"
      description="Manage your login credentials"
    >
      <div className="space-y-6">
        <EmailSection form={form} />

        <div className="border-t border-border" />

        <PasswordSection form={form} />
      </div>
    </SettingsCard>
  );
}
