import { useForm, type FieldErrors } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useCallback, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  profileSchema,
  type ProfileFormData,
  defaultProfileData,
} from "@/features/settings/schemas/profileSchema";
import { useProfile, useUpdateProfile, type UpdateProfileData, type UserProfile } from "@/hooks/use-settings";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { NRC_FIELD_MODE } from "@shared/profile-policy";
import { formatLocalDate, parseLocalDate } from "./profile-date";
import { isUsableProfile, profileKey, profileNeedsRead, subscribeProfileRead } from "./profile-read";

type SubmitResult = { saved: true } | { saved: false; errors: FieldErrors<ProfileFormData> } | { saved: false; unavailable: true };
type AppliedProfile = { data: UserProfile; operation: OperationLifetime | null };

const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const isOnline = () => onlineManager.isOnline() && globalThis.navigator?.onLine !== false;
class ProfileSubmissionUnavailableError extends Error {}

export interface UseProfileFormReturn {
  form: ReturnType<typeof useForm<ProfileFormData>>;
  profile?: UserProfile;
  state: "paused" | "loading" | "error" | "ready";
  canSave: boolean;
  isRetrying: boolean;
  retry: () => void;
  isLoading: boolean;
  isSubmitting: boolean;
  onSubmit: () => Promise<SubmitResult>;
  isDirty: boolean;
  saveProfile: (data: ProfileFormData) => Promise<void>;
}

export function useProfileForm(): UseProfileFormReturn {
  const read = useProfile();
  const client = useQueryClient();
  const updateProfile = useUpdateProfile({ notify: false, requireBaseline: true });
  const operation = captureOperationLifetime();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const subscribeRead = useCallback((notify: () => void) => subscribeProfileRead(client, notify), [client]);
  const getReadBlocked = useCallback(() => profileNeedsRead(client), [client]);
  const readBlocked = useSyncExternalStore(subscribeRead, getReadBlocked, getReadBlocked);
  const [applied, setApplied] = useState<AppliedProfile | null>(null);
  const latestApplied = useRef<AppliedProfile | null>(null);

  const form = useForm<ProfileFormData>({
    resolver: zodResolver(profileSchema),
    defaultValues: defaultProfileData as ProfileFormData,
    mode: "onBlur", // Validate on blur for better UX
  });
  const { reset, formState: { isDirty, dirtyFields, isSubmitting } } = form;
  const readSucceeded = !read.isPending && !read.isLoading && !read.isError && !read.error;
  const profile = readSucceeded && !readBlocked && !read.isPlaceholderData && isUsableProfile(read.data, operation) ? read.data : undefined;
  const sameIdentity = !!profile && !!applied && applied.operation === operation && applied.data.id === profile.id;

  // A picture or banner upload can refresh this data. Keep edits only for the same identity.
  useEffect(() => {
    if (!profile || (sameIdentity && applied?.data === profile)) return;
    reset(transformApiToFormData(profile), { keepDirtyValues: sameIdentity });
    const baseline = { data: profile, operation };
    latestApplied.current = baseline;
    setApplied(baseline);
  }, [applied, operation, profile, reset, sameIdentity]);

  let state: UseProfileFormReturn["state"] = "loading";
  if (!online || read.fetchStatus === "paused") state = "paused";
  else if (sameIdentity) state = "ready";
  else if (readBlocked || read.isError || read.error || (readSucceeded && !profile)) state = "error";

  const canSave = state === "ready" && applied?.data === profile &&
    (read.fetchStatus === "idle" || read.fetchStatus === undefined);
  const canSubmit = useCallback(() => {
    if (!canSave || !isOnline() || captureOperationLifetime() !== operation || (operation && !operation.active) ||
      profileNeedsRead(client) || updateProfile.isPending) return false;
    // Read the live query before dispatch, including changes React has not rendered yet.
    const current = client.getQueryState(profileKey);
    if (!current) return !read.isSuccess;
    return current.status === "success" && current.fetchStatus === "idle" && !current.isInvalidated && current.data === applied?.data;
  }, [applied, canSave, client, operation, read.isSuccess, updateProfile.isPending]);

  const applySave = useCallback(
    async (data: ProfileFormData) => {
      if (!canSubmit()) throw new ProfileSubmissionUnavailableError();
      const apiData = transformFormToApiData(data);
      const saved = await updateProfile.mutateAsync(apiData);
      const baseline = latestApplied.current;
      const current = client.getQueryState(profileKey);
      if (captureOperationLifetime() !== operation || !baseline || baseline.operation !== operation || !isUsableProfile(saved, operation) ||
        saved.id !== baseline.data.id || profileNeedsRead(client) ||
        (current && (current.status !== "success" || current.data !== saved || current.fetchStatus !== "idle"))) return false;
      reset(transformApiToFormData(saved));
      return true;
    },
    [canSubmit, client, operation, reset, updateProfile]
  );

  const saveProfile = useCallback(async (data: ProfileFormData) => { await applySave(data); }, [applySave]);

  const onSubmit = useCallback(async (): Promise<SubmitResult> => {
    let result: SubmitResult = { saved: false, unavailable: true };
    if (!canSubmit()) return result;
    await form.handleSubmit(
      async data => {
        try {
          if (await applySave(data)) result = { saved: true };
        } catch (error) {
          if (!(error instanceof ProfileSubmissionUnavailableError)) throw error;
        }
      },
      errors => { result = { saved: false, errors }; },
    )();
    return result;
  }, [applySave, canSubmit, form]);

  return {
    form,
    profile,
    state,
    canSave,
    isRetrying: read.fetchStatus === "fetching",
    retry: () => { if (isOnline()) void read.refetch?.({ cancelRefetch: false }); },
    isLoading: state === "loading" || state === "paused",
    isSubmitting: isSubmitting || updateProfile.isPending,
    onSubmit,
    isDirty: isDirty || Object.keys(dirtyFields).length > 0,
    saveProfile,
  };
}

/**
 * Helper: Strip +260 country code from phone number for display
 */
function stripCountryCode(phone: string | undefined): string {
  if (!phone) return "";
  // If starts with +260, remove it to show just the 9 digits
  if (phone.startsWith("+260")) {
    return phone.substring(4); // Remove "+260"
  }
  return phone;
}

/**
 * Helper: Add +260 country code to phone number for storage
 */
function addCountryCode(phone: string | undefined): string | null {
  if (!phone) return null;
  // If already has +, return as is
  if (phone.startsWith("+")) return phone;
  // If it's 9 digits, add +260
  if (/^[0-9]{9}$/.test(phone)) {
    return `+260${phone}`;
  }
  // If it's 10 digits and starts with 0, remove 0 and add +260
  if (/^0[0-9]{9}$/.test(phone)) {
    return `+260${phone.substring(1)}`;
  }
  // Otherwise return as is (will fail validation)
  return phone;
}

/**
 * Helper: Convert country name to ISO 3166-1 alpha-2 code
 * For backward compatibility with existing data
 */
function convertCountryToCode(country: string): string {
  // If already a 2-letter code, return it
  if (country.length === 2) {
    return country.toUpperCase();
  }

  // Map common country names to codes
  const nameToCode: Record<string, string> = {
    Zambia: "ZM",
    "United States": "US",
    "United Kingdom": "GB",
    Canada: "CA",
    Australia: "AU",
    India: "IN",
    "South Africa": "ZA",
    Kenya: "KE",
    Nigeria: "NG",
    Germany: "DE",
    France: "FR",
  };

  return nameToCode[country] || "ZM"; // Default to Zambia
}

/**
 * Address shape as returned by the profile API, including legacy field names
 * (`street`, `zip`) retained for backward compatibility with older records.
 */
interface RawProfileAddress {
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  /** @deprecated legacy field, mapped to addressLine1 */
  street?: string;
  /** @deprecated legacy field, mapped to postalCode */
  zip?: string;
}

/**
 * Raw profile payload consumed by the profile form. Models the canonical
 * profile fields plus a few legacy/transitional fields the transform still
 * reads defensively (`profilePicture`, and address
 * `street`/`zip`). Every field is optional because the transform supplies its
 * own defaults, and values may be `null` since they originate from nullable DB
 * columns.
 */
export interface RawProfileApiResponse {
  fullName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  displayName?: string | null;
  birthday?: string | null;
  birthdayHideYear?: boolean | null;
  timezone?: string | null;
  gender?: string | null;
  phoneNumberMobile?: string | null;
  phoneNumberWork?: string | null;
  phoneNumberHome?: string | null;
  occupation?: string | null;
  bio?: string | null;
  nrc?: string | null;
  socialLinks?: ProfileFormData["socialLinks"] | null;
  bannerUrl?: string | null;
  address?: RawProfileAddress | null;
  annualIncome?: string | null;
  incomeFrequency?: string | null;
  employmentStatus?: string | null;
  investmentGoal?: string | null;
  riskTolerance?: string | null;
  profilePictureUrl?: string | null;
  /** @deprecated legacy field, superseded by profilePictureUrl */
  profilePicture?: string | null;
}

/**
 * Transform API response data to form data format
 */
export function transformApiToFormData(
  apiData: RawProfileApiResponse
): ProfileFormData {
  return {
    fullName: apiData.fullName || "",
    firstName: apiData.firstName || "",
    lastName: apiData.lastName || "",
    displayName: apiData.displayName || undefined,
    // Local calendar day, not new Date("YYYY-MM-DD") (UTC midnight).
    birthday: apiData.birthday ? parseLocalDate(apiData.birthday) : null,
    birthdayHideYear: apiData.birthdayHideYear ?? false,
    timezone: apiData.timezone || "Africa/Lusaka",
    gender:
      (apiData.gender as ProfileFormData["gender"]) ||
      (undefined as unknown as ProfileFormData["gender"]),
    phoneNumberMobile: stripCountryCode(apiData.phoneNumberMobile ?? undefined),
    phoneNumberWork: stripCountryCode(apiData.phoneNumberWork ?? undefined),
    phoneNumberHome: apiData.phoneNumberHome || undefined,
    occupation: apiData.occupation || undefined,
    bio: apiData.bio || "",
    nrc: apiData.nrc || "",
    socialLinks: apiData.socialLinks || {
      linkedin: "",
      facebook: "",
      twitter: "",
      github: "",
      email: "",
      website: "",
    },
    bannerUrl: apiData.bannerUrl || undefined,
    address: apiData.address
      ? {
          // Map legacy 'street' to 'addressLine1', or use new 'addressLine1'
          addressLine1:
            apiData.address.addressLine1 || apiData.address.street || "",
          addressLine2: apiData.address.addressLine2 || "",
          city: apiData.address.city || "",
          state: apiData.address.state || "",
          // Map legacy 'zip' to 'postalCode', or use new 'postalCode'
          postalCode: apiData.address.postalCode || apiData.address.zip || "",
          // Convert "Zambia" to "ZM", or use an existing ISO code
          country: convertCountryToCode(apiData.address.country || "Zambia"),
        }
      : { addressLine1: "", city: "", country: "ZM" },
    annualIncome: apiData.annualIncome || undefined,
    incomeFrequency:
      (apiData.incomeFrequency as ProfileFormData["incomeFrequency"]) ||
      "monthly",
    employmentStatus:
      (apiData.employmentStatus as ProfileFormData["employmentStatus"]) ||
      undefined,
    investmentGoal:
      (apiData.investmentGoal as ProfileFormData["investmentGoal"]) ||
      undefined,
    riskTolerance:
      (apiData.riskTolerance as ProfileFormData["riskTolerance"]) || undefined,
    profilePicture:
      apiData.profilePictureUrl || apiData.profilePicture || undefined,
  };
}

/**
 * Transform form data to the PUT /api/settings/profile body.
 *
 * Builds the body from an explicit list of the keys the server accepts; the
 * server refuses any other key. NRC is sent only while NRC_FIELD_MODE is
 * "editable" ("" clears it). Not sent: profilePicture and bannerUrl (saved by
 * their upload endpoints).
 */
export function transformFormToApiData(
  formData: ProfileFormData
): UpdateProfileData {
  const { address, socialLinks } = formData;
  return {
    fullName: formData.fullName,
    firstName: formData.firstName,
    lastName: formData.lastName,
    displayName: formData.displayName,
    // The picked calendar day as YYYY-MM-DD; toISOString() would shift it in UTC+ zones.
    birthday: formData.birthday ? formatLocalDate(formData.birthday) : null,
    birthdayHideYear: formData.birthdayHideYear,
    timezone: formData.timezone,
    bio: formData.bio,
    gender: formData.gender,
    // Add +260 prefix if user entered only 9 digits; empty becomes null
    phoneNumberMobile: addCountryCode(formData.phoneNumberMobile),
    phoneNumberWork: addCountryCode(formData.phoneNumberWork),
    phoneNumberHome: formData.phoneNumberHome || null,
    occupation: formData.occupation,
    address: {
      addressLine1: address.addressLine1,
      addressLine2: address.addressLine2,
      city: address.city,
      state: address.state,
      postalCode: address.postalCode,
      country: address.country,
    },
    annualIncome: formData.annualIncome || null,
    incomeFrequency: formData.incomeFrequency,
    employmentStatus: formData.employmentStatus,
    investmentGoal: formData.investmentGoal,
    riskTolerance: formData.riskTolerance,
    ...(NRC_FIELD_MODE === "editable" ? { nrc: formData.nrc ?? "" } : {}),
    socialLinks: {
      linkedin: socialLinks.linkedin,
      facebook: socialLinks.facebook,
      twitter: socialLinks.twitter,
      github: socialLinks.github,
      email: socialLinks.email,
      website: socialLinks.website,
    },
  };
}
