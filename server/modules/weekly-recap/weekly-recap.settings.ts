/**
 * OPS-007 / NEW-31: a weekly-recap settings save commits together with its
 * audit row. The household is locked first (the audit row's foreign key takes
 * KEY SHARE on it; household-first is the order the membership paths use), the
 * settings are written, and the audit row is written through the same
 * transaction, so a failed audit rolls the settings write back (Rules 9 and 10).
 */
import { businessAuditService } from "../../services/BusinessAuditService";
import { withTransaction } from "../../utils/withTransaction";
import { patchWeeklyRecapSettingsInTx, type WeeklyRecapSettings } from "../../repositories/UserDisplayPreferences";
import { lockAuditHousehold, type PersonalSettingsContext } from "../settings/settings.preferences.service";

export const RECAP_SETTINGS_AUDIT_ACTION = "weekly_recap_settings_update";

export async function saveWeeklyRecapSettings(
  context: PersonalSettingsContext,
  data: Partial<WeeklyRecapSettings>,
): Promise<WeeklyRecapSettings> {
  const { userId, householdId, ipAddress } = context;
  return withTransaction(async (tx) => {
    await lockAuditHousehold(tx, householdId);
    const next = await patchWeeklyRecapSettingsInTx(tx, userId, data);
    await businessAuditService.log({
      householdId,
      userId,
      action: "UPDATE",
      entityType: "user",
      entityId: userId,
      details: { action: RECAP_SETTINGS_AUDIT_ACTION, settings: data },
      ipAddress,
      tx,
    });
    return next;
  });
}
