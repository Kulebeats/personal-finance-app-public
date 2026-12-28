import type { UserProfile } from "@/hooks/use-settings";

type ProfileFixture = Pick<UserProfile,
  | "id" | "username" | "email" | "firstName" | "lastName" | "fullName" | "displayName"
  | "birthday" | "birthdayHideYear" | "timezone" | "gender" | "bio" | "nrc" | "occupation"
  | "phoneNumberMobile" | "phoneNumberWork" | "phoneNumberHome" | "address" | "socialLinks"
  | "annualIncome" | "incomeFrequency" | "employmentStatus" | "investmentGoal" | "riskTolerance"
  | "profilePictureUrl" | "bannerUrl"
>;

export function ownProfileFixture(id: string, fields: Partial<ProfileFixture> = {}): ProfileFixture {
  return {
    id, username: id, email: `${id}@example.test`, firstName: null, lastName: null, fullName: null, displayName: null,
    birthday: null, birthdayHideYear: false, timezone: null, gender: null, bio: null, nrc: null, occupation: null,
    phoneNumberMobile: null, phoneNumberWork: null, phoneNumberHome: null, address: null, socialLinks: null,
    annualIncome: null, incomeFrequency: null, employmentStatus: null, investmentGoal: null, riskTolerance: null,
    profilePictureUrl: null, bannerUrl: null, ...fields,
  };
}

const nullableClears = new Set([
  "phoneNumberMobile", "phoneNumberWork", "phoneNumberHome", "annualIncome", "nrc", "employmentStatus", "investmentGoal", "riskTolerance",
]);

export function storedProfileFixture(profile: ProfileFixture, submitted: Record<string, unknown>): ProfileFixture {
  const stored = Object.fromEntries(Object.entries(submitted).map(([key, value]) => {
    if (value === "" && nullableClears.has(key)) return [key, null];
    if (key === "annualIncome" && typeof value === "string") {
      const [whole, cents = ""] = value.split(".");
      return [key, `${whole.replace(/^0+(?=\d)/, "")}.${cents.padEnd(2, "0")}`];
    }
    return [key, value];
  }));
  return { ...profile, ...stored };
}
