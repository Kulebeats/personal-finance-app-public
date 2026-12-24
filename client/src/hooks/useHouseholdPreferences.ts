import { useQuery } from "@tanstack/react-query";
import { apiCall } from "@/lib/api";
import type { HouseholdPreferences } from "@/hooks/use-settings";

export const householdPreferencesKey = ["householdPreferences"] as const;

// GET /api/settings/preferences: household policy, readable by every member.
export async function fetchHouseholdPreferences(): Promise<HouseholdPreferences | null> {
  const result = await apiCall<{ success: boolean; data: { preferences: HouseholdPreferences | null } }>(
    "/settings/preferences",
  );
  return result.data.preferences;
}

/** NEW-16: whether the household rollover switch is on; undefined while that is not known. */
export function useIsHouseholdRolloverOn(enabled: boolean): boolean | undefined {
  const { data: preferences } = useQuery({
    queryKey: householdPreferencesKey,
    queryFn: fetchHouseholdPreferences,
    enabled,
  });
  // No stored row means the household never turned it on.
  return preferences === undefined ? undefined : preferences?.autoRolloverBudget ?? false;
}
