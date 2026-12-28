import React, { useState } from "react";
import { FormProvider, type FieldErrors } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Loader2, User, Phone, Wallet } from "lucide-react";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { useProfileForm } from "./useProfileForm";
import { toast } from "sonner";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import type { ProfileFormData } from "@/features/settings/schemas/profileSchema";

// Sub-components
import { ProfilePersonalFields } from "./components/ProfilePersonalFields";
import { ContactFields } from "./components/ContactFields";
import { FinancialProfileFields } from "./components/FinancialProfileFields";
import { ProfileCompletenessWidget } from "./components/ProfileCompletenessWidget";

function errorFields(errors: FieldErrors<ProfileFormData>): string[] {
  const fields: string[] = [];
  for (const [name, error] of Object.entries(errors)) {
    if (!error) continue;
    if ("type" in error) {
      fields.push(name);
    } else {
      for (const [childName, childError] of Object.entries(error)) {
        if (childError && typeof childError === "object" && "type" in childError) {
          fields.push(`${name}.${childName}`);
        }
      }
    }
  }
  return fields;
}

export function ProfileForm() {
  const { form, profile, state, canSave, isRetrying, retry, isSubmitting, onSubmit } = useProfileForm();
  const [activeTab, setActiveTab] = useState("personal");
  const [focusField, setFocusField] = useState<string | null>(null);
  const formRef = React.useRef<HTMLFormElement>(null);
  const mounted = React.useRef(false);

  React.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  React.useEffect(() => {
    if (!focusField) return;
    const timer = window.setTimeout(() => {
      const control = formRef.current?.elements.namedItem(focusField)
        ?? formRef.current?.elements.namedItem(focusField.split(".").pop() ?? "");
      if (control instanceof HTMLElement) control.focus();
      else formRef.current?.querySelector<HTMLButtonElement>('[role="tab"][data-state="active"]')?.focus();
      setFocusField(null);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activeTab, focusField]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const operation = captureOperationLifetime();
    const canNotify = () => mounted.current && captureOperationLifetime() === operation && (!operation || operation.active);
    try {
      const result = await onSubmit();
      if (!canNotify()) return;
      if (result.saved) {
        toast.success("Profile updated successfully");
      } else if ("errors" in result) {
        // Find which tab has errors and switch to it
        const invalidFields = errorFields(result.errors);

        // Map fields to tabs
        const fieldToTab: Record<string, string> = {
          firstName: "personal",
          lastName: "personal",
          fullName: "personal",
          birthday: "personal",
          gender: "personal",
          nrc: "personal",
          profilePicture: "personal",
          bannerUrl: "personal",
          phoneNumberMobile: "contact",
          phoneNumberWork: "contact",
          address: "contact",
          employmentStatus: "financial",
          annualIncome: "financial",
          investmentGoal: "financial",
          riskTolerance: "financial",
        };

        const firstErrorField = invalidFields[0];
        const targetTab = firstErrorField
          ? fieldToTab[firstErrorField]
            || (firstErrorField.startsWith("socialLinks.") ? "personal" : null)
            || (firstErrorField.startsWith("address.") ? "contact" : null)
          : null;

        if (targetTab) {
          setActiveTab(targetTab);
          setFocusField(firstErrorField);
        }

        // Generate a more helpful error message
        const missingFieldNames = invalidFields.map((field) => {
          // simple mapping to user friendly names
          const names: Record<string, string> = {
            firstName: "First Name",
            lastName: "Last Name",
            fullName: "Display Name",
            birthday: "Date of Birth",
            gender: "Gender",
            nrc: "NRC",
            profilePicture: "Profile Picture",
            bannerUrl: "Cover Photo",
            "socialLinks.email": "Email",
            address: "Address/City",
          };
          return names[field] || field;
        });

        toast.error("Profile update failed", {
          description: missingFieldNames.length
            ? `Please fix errors in: ${missingFieldNames.join(", ")}`
            : "Review the required fields and try again.",
        });
      }
    } catch (error) {
      if (!canNotify()) return;
      toast.error("Failed to update profile", {
        description: "We could not confirm whether your changes were saved. Refresh your profile before trying again.",
      });
    }
  };

  const handleTabChange = async (newTab: string) => {
    if (activeTab === "personal" && newTab !== "personal") {
      // Validate mandatory fields before leaving personal tab
      const valid = await form.trigger([
        "firstName",
        "lastName",
        "birthday",
        "gender",
        "socialLinks.email",
      ]);

      if (!valid) {
        toast.error("Please fill in all mandatory fields before proceeding.", {
          description:
            "First Name, Last Name, DOB, Gender, and Email are required.",
        });
        return;
      }
    }
    setActiveTab(newTab);
  };

  if (state !== "ready") {
    return (
      <SettingsCard title="Profile" description="Manage your personal information">
        {state === "error" ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive">Your profile could not be loaded.</p>
            <Button type="button" variant="outline" onClick={retry} disabled={isRetrying}>
              {isRetrying ? "Retrying…" : "Retry loading profile"}
            </Button>
          </div>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {state === "paused" ? "Waiting for a connection to load your profile." : "Loading your profile."}
          </p>
        )}
      </SettingsCard>
    );
  }

  return (
    <SettingsCard
      title="Profile"
      description="Manage your personal information"
      action={
        <div className="flex flex-wrap items-center gap-4">
          <FormProvider {...form}>
            {/* Nano Widget needs context */}
            <ProfileCompletenessWidget />
          </FormProvider>

          <Button
            type="submit"
            form="profile-form"
            disabled={isSubmitting || !canSave}
            className="bg-rose-400 hover:bg-rose-500 text-white min-w-[100px]"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Saving
              </>
            ) : (
              "Save"
            )}
          </Button>
        </div>
      }
    >
      {isRetrying && <p role="status" className="text-sm text-muted-foreground">Refreshing your profile before you can save.</p>}
      <FormProvider {...form}>
        <form ref={formRef} id="profile-form" onSubmit={handleSubmit} className="space-y-6">
          {/* Locked while saving: the reply resets the form, so an edit typed in flight would be lost. */}
          <fieldset disabled={isSubmitting} aria-busy={isSubmitting} className="m-0 min-w-0 border-0 p-0">
          <Tabs
            value={activeTab}
            onValueChange={handleTabChange}
            className="w-full"
          >
            <TabsList className="grid w-full grid-cols-3 mb-8">
              <TabsTrigger value="personal" className="flex items-center gap-2">
                <User className="h-4 w-4" />
                Personal
              </TabsTrigger>
              <TabsTrigger value="contact" className="flex items-center gap-2">
                <Phone className="h-4 w-4" />
                Contact
              </TabsTrigger>
              <TabsTrigger
                value="financial"
                className="flex items-center gap-2"
              >
                <Wallet className="h-4 w-4" />
                Financial
              </TabsTrigger>
            </TabsList>

            {/* TAB 1: PERSONAL */}
            <TabsContent value="personal">
              <ProfilePersonalFields form={form} profile={profile} />
            </TabsContent>

            {/* TAB 2: CONTACT */}
            <TabsContent value="contact">
              <ContactFields form={form} />
            </TabsContent>

            {/* TAB 3: FINANCIAL */}
            <TabsContent value="financial">
              <FinancialProfileFields form={form} />
            </TabsContent>
          </Tabs>
          </fieldset>
        </form>
      </FormProvider>
    </SettingsCard>
  );
}

export default ProfileForm;
