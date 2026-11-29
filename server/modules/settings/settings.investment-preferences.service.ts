/**
 * NEW-26 follow-up: an investment notification preference save commits together
 * with its audit row. The write and its audit run in one transaction, so a
 * failed audit rolls the write back (Rules 9 and 10). A user with no household
 * is audited too, with a null household id (owner ruling, 28 Nov 2026).
 */
import { and, eq } from "drizzle-orm";
import { householdMembers } from "@shared/schema";
import { businessAuditService } from "../../services/BusinessAuditService";
import { withTransaction, type TransactionType } from "../../utils/withTransaction";
import { lockUserMembership } from "../../repositories/householdMembershipLock";
import { SessionContextChangedError } from "../../core/authz/session-preconditions";
import {
  writeNotificationPreferencesInTx,
  type NotificationCreationDefaults,
  type NotificationPreferencePatch,
  type NotificationPreferenceWrite,
} from "../../repositories/UserNotificationPreferences";
import { lockAuditHousehold, type PersonalSettingsContext } from "./settings.preferences.service";

const INVESTMENT_PREFERENCE_DEFAULTS: NotificationCreationDefaults = {
  inAppEnabled: true, emailEnabled: true, pushEnabled: false,
};

/**
 * The household was picked before this transaction, so membership is re-read
 * under the lock each membership change takes (#40 follow-up):
 * - a picked household: its row KEY SHARE (removal and leave hold it FOR UPDATE),
 *   then the user's membership in it must still exist;
 * - no household: the per-user membership lock (a join takes it after its
 *   household row), then the user must still have no membership.
 * Either way a changed scope is the typed 409 SESSION_CONTEXT_CHANGED, never a
 * parent lock taken out of order. Both locks are held to commit.
 */
async function lockCurrentMembershipScope(tx: TransactionType, userId: string, householdId: string | null): Promise<void> {
  if (householdId) {
    await lockAuditHousehold(tx, householdId);
    const [membership] = await tx.select({ userId: householdMembers.userId }).from(householdMembers)
      .where(and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId))).limit(1);
    if (!membership) throw new SessionContextChangedError();
    return;
  }
  await lockUserMembership(tx, userId);
  const [membership] = await tx.select({ householdId: householdMembers.householdId }).from(householdMembers)
    .where(eq(householdMembers.userId, userId)).limit(1);
  if (membership) throw new SessionContextChangedError();
}

/**
 * Lock order: the membership scope (above) -> users FOR UPDATE -> the
 * preference row FOR UPDATE, the household-first order the profile save and the
 * membership paths use. Every save is audited in the same transaction; with no
 * household the row's household id is null (audit_logs.household_id is
 * nullable), never a sentinel id.
 */
export async function saveInvestmentNotificationPreference(
  context: PersonalSettingsContext,
  patch: NotificationPreferencePatch,
): Promise<NotificationPreferenceWrite> {
  const { userId, householdId, ipAddress } = context;
  return withTransaction(async (tx) => {
    await lockCurrentMembershipScope(tx, userId, householdId);
    const [write] = await writeNotificationPreferencesInTx(tx, userId, [patch], INVESTMENT_PREFERENCE_DEFAULTS);
    const { previous, updated } = write;
    if (previous) {
      await businessAuditService.logUpdate({
        householdId, userId, entityType: "user", entityId: previous.id, ipAddress, tx,
        oldValue: {
          inAppEnabled: previous.inAppEnabled,
          emailEnabled: previous.emailEnabled,
          pushEnabled: previous.pushEnabled,
          thresholdAmount: previous.thresholdAmount,
        },
        newValue: {
          inAppEnabled: patch.inAppEnabled,
          emailEnabled: patch.emailEnabled,
          pushEnabled: patch.pushEnabled,
          thresholdAmount: updated.thresholdAmount,
        },
        metadata: { action: "investment_notification_preference_update" },
      });
    } else {
      await businessAuditService.logCreate({
        householdId, userId, entityType: "user", entityId: updated.id, ipAddress, tx,
        newValue: {
          notificationType: patch.notificationType,
          inAppEnabled: patch.inAppEnabled ?? INVESTMENT_PREFERENCE_DEFAULTS.inAppEnabled,
          emailEnabled: patch.emailEnabled ?? INVESTMENT_PREFERENCE_DEFAULTS.emailEnabled,
          pushEnabled: patch.pushEnabled ?? INVESTMENT_PREFERENCE_DEFAULTS.pushEnabled,
          thresholdAmount: updated.thresholdAmount,
        },
        metadata: { action: "investment_notification_preference_create" },
      });
    }
    return write;
  });
}
