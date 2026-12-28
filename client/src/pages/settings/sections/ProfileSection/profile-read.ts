import { isCancelledError, replaceEqualDeep, type QueryCache, type QueryClient } from "@tanstack/react-query";
import type { UpdateProfileData, UserProfile } from "@/hooks/use-settings";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";

export const profileKey = ["profile"] as const;

const editableTextFields = [
  "fullName", "firstName", "lastName", "displayName", "birthday", "timezone", "gender",
  "phoneNumberMobile", "phoneNumberWork", "phoneNumberHome", "occupation", "bio", "nrc",
  "annualIncome", "incomeFrequency", "employmentStatus", "investmentGoal", "riskTolerance",
];
const editableFields = [...editableTextFields, "birthdayHideYear", "address", "socialLinks"];
const textFields = [...editableTextFields, "bannerUrl", "profilePictureUrl", "profilePicture"];
const addressFields = ["addressLine1", "addressLine2", "city", "state", "postalCode", "country", "street", "zip"];
const socialFields = ["linkedin", "facebook", "twitter", "github", "email", "website"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function optionalText(value: unknown) {
  return value == null || typeof value === "string";
}

function optionalTextRecord(value: unknown, keys: string[]) {
  return value == null || (isRecord(value) && keys.every(key => optionalText(value[key])));
}

function isProfileIdentity(value: unknown, operation: OperationLifetime | null): value is Record<string, unknown> {
  if (!isRecord(value) || (operation && !operation.active)) return false;
  const subject = operation?.expectations?.subject;
  if (subject && value.id !== subject) return false;
  return value.id === undefined || (typeof value.id === "string" && !!value.id.trim());
}

function hasValidProfileFields(value: Record<string, unknown>) {
  return textFields.every(key => optionalText(value[key])) &&
    (value.birthdayHideYear == null || typeof value.birthdayHideYear === "boolean") &&
    optionalTextRecord(value.address, addressFields) && optionalTextRecord(value.socialLinks, socialFields);
}

export function isUsableProfile(value: unknown, operation: OperationLifetime | null): value is UserProfile {
  if (!isProfileIdentity(value, operation)) return false;
  // The own-profile DTO includes editable columns even before the user fills them in.
  if (operation?.expectations?.subject && editableFields.some(key => value[key] === undefined)) return false;
  return editableFields.some(key => key in value) && hasValidProfileFields(value);
}

function profileFromEnvelope(value: unknown): unknown {
  return isRecord(value) && value.success === true && isRecord(value.data) ? value.data.profile : undefined;
}

export class ProfileAuthorityWithheldError extends Error {
  readonly authorityWithheld = true;

  constructor(cause?: unknown) {
    super("The profile could not be verified.", { cause });
  }
}

const identityOnlyReads = new WeakSet<object>();

export function readSharedProfileEnvelope(value: unknown, operation: OperationLifetime | null, previous: unknown): UserProfile {
  const profile = profileFromEnvelope(value);
  if (isUsableProfile(profile, operation)) return profile;
  // Consumers that only need the actor can read an identity response. Keep a verified editor baseline intact.
  if (isProfileIdentity(profile, operation) && profile.id && hasValidProfileFields(profile) && !isUsableProfile(previous, operation)) {
    identityOnlyReads.add(profile);
    return profile as unknown as UserProfile;
  }
  throw new ProfileAuthorityWithheldError();
}

export function shareProfileQueryData(previous: unknown, incoming: unknown) {
  // A full response can reach the cache between decoding this GET and committing it.
  if (isRecord(incoming) && identityOnlyReads.has(incoming) && isUsableProfile(previous, captureOperationLifetime())) {
    throw new ProfileAuthorityWithheldError();
  }
  return replaceEqualDeep(previous, incoming);
}

export function readProfileEnvelope(value: unknown, operation: OperationLifetime | null): UserProfile {
  const profile = profileFromEnvelope(value);
  if (!isUsableProfile(profile, operation)) {
    throw new Error("The profile response could not be verified.");
  }
  return profile;
}

const emptyIsNull = new Set([
  "phoneNumberMobile", "phoneNumberWork", "phoneNumberHome", "annualIncome", "nrc", "employmentStatus", "investmentGoal", "riskTolerance",
]);

function incomeAtStoragePrecision(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,13}(\.\d{1,2})?$/.test(value)) return undefined;
  const [integer, fraction = ""] = value.split(".");
  return `${integer.replace(/^0+(?=\d)/, "")}.${fraction.padEnd(2, "0")}`;
}

function sameProfileRecord(expected: unknown, actual: unknown) {
  if (!isRecord(expected) || !isRecord(actual)) return expected === actual;
  const entries = Object.entries(expected).filter(([, value]) => value !== undefined);
  return entries.length === Object.keys(actual).length && entries.every(([key, value]) => actual[key] === value);
}

export function matchesProfileSave(profile: UserProfile, submitted: UpdateProfileData) {
  return (Object.entries(submitted) as [keyof UpdateProfileData, unknown][]).every(([key, value]) => {
    if (value === undefined) return true;
    // The server maps explicit clears to null and stores income as decimal(15, 2).
    const expected = value === "" && emptyIsNull.has(key) ? null : value;
    const actual = profile[key];
    if (key === "address" || key === "socialLinks") return sameProfileRecord(expected, actual);
    if (key === "annualIncome" && expected !== null) {
      const decimal = incomeAtStoragePrecision(expected);
      return decimal !== undefined && incomeAtStoragePrecision(actual) === decimal;
    }
    return expected === actual;
  });
}

export class ProfileReadRequiredError extends Error {
  constructor() {
    super("Reload your profile before saving.");
  }
}

export function captureProfileSave(client: QueryClient, data: UpdateProfileData, requireBaseline: boolean) {
  const operation = captureOperationLifetime();
  const initial = client.getQueryState<UserProfile>(profileKey);
  let baselineChanged = false;
  let readLost = false;
  const usable = (state: typeof initial) => state?.status === "success" && isUsableProfile(state.data, operation) && !profileNeedsRead(client);
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if ((event.type !== "updated" && event.type !== "removed") ||
      event.query.queryKey.length !== 1 || event.query.queryKey[0] !== profileKey[0]) return;
    const current = client.getQueryState<UserProfile>(profileKey);
    if (event.type === "removed" || current?.status === "error" || (current?.status === "success" && !usable(current))) readLost = true;
    baselineChanged ||= current?.data !== initial?.data;
  });

  return {
    data, operation, dispose: unsubscribe,
    assertBeforeSend() {
      const current = client.getQueryState<UserProfile>(profileKey);
      if (!requireBaseline && !initial && !current && !readLost) return;
      if (!usable(initial) || !usable(current) || baselineChanged || readLost || current?.data !== initial?.data ||
        current?.fetchStatus !== "idle" || current.isInvalidated) throw new ProfileReadRequiredError();
    },
    acceptedProfile(acknowledged: UserProfile) {
      const current = client.getQueryState<UserProfile>(profileKey);
      if (readLost || (current && !usable(current))) throw new ProfileReadRequiredError();
      const subject = initial?.data?.id;
      if (subject && (acknowledged.id !== subject || current?.data?.id !== subject)) throw new ProfileReadRequiredError();
      if (current?.data && current.dataUpdateCount !== initial?.dataUpdateCount) {
        // A completed refresh may be newer than the PUT snapshot. Never replace it with the acknowledgement.
        if (!matchesProfileSave(current.data, data)) throw new ProfileReadRequiredError();
        return current.data;
      }
      return client.setQueryData<UserProfile>(profileKey, acknowledged) ?? acknowledged;
    },
  };
}

const observedCaches = new WeakSet<QueryCache>();
const unverifiedProfiles = new WeakSet<object>();

export function profileNeedsRead(client: QueryClient) {
  const query = client.getQueryCache().find({ queryKey: profileKey, exact: true });
  return !!query && unverifiedProfiles.has(query);
}

export function subscribeProfileRead(client: QueryClient, notify: () => void) {
  const cache = client.getQueryCache();
  if (!observedCaches.has(cache)) {
    observedCaches.add(cache);
    const existing = cache.find({ queryKey: profileKey, exact: true });
    if (existing?.state.status === "error" || (existing?.state.status === "success" &&
      !isUsableProfile(existing.state.data, captureOperationLifetime()))) unverifiedProfiles.add(existing);

    // A late cache write from an upload or save cannot recover a failed read.
    cache.subscribe(event => {
      if (event.type !== "updated" || event.query.queryKey.length !== 1 || event.query.queryKey[0] !== profileKey[0]) return;
      if (event.action.type === "error" && !isCancelledError(event.action.error)) unverifiedProfiles.add(event.query);
      if (event.action.type === "success" && !event.action.manual) {
        if (isUsableProfile(event.query.state.data, captureOperationLifetime())) unverifiedProfiles.delete(event.query);
        else unverifiedProfiles.add(event.query);
      }
    });
  }

  return cache.subscribe(event => {
    if ((event.type === "updated" || event.type === "removed") &&
      event.query.queryKey.length === 1 && event.query.queryKey[0] === profileKey[0]) notify();
  });
}
