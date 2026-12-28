import { db } from "../db";
import type { TransactionType } from "../utils/withTransaction";
import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import {
  goals,
  householdMembers,
  notifications,
  recurringTransactions,
  type InsertNotification,
  type Notification,
} from "@shared/schema";
import { NOTIFICATION_TYPES } from "@shared/notificationTypes";
import { isHouseholdRole } from "../core/authz/capabilities";
import { visibleGoalProgressSources } from "../core/authz/goal-progress-visibility";
import type { HouseholdContext } from "../middleware/householdGuard";
import { visibleRulePredicate } from "../services/recurring/RecurringAudienceQuery";
import { HOUSEHOLD_NOTIFICATION_EXCLUDED_ROLES } from "../services/notification/audience";
import { isPostgresError } from "../utils/postgresError";

// Delivery claims are internal idempotency evidence, including when delivery
// failed or was withdrawn. They are never notifications in the user interface.
// A-55: a notice about a household stays readable only while its recipient is
// still a member of that household; leaving or removal withdraws it from every
// read (list, count, detail, read and archive). Source-specific goal and
// recurring notices also require present visibility of their source.
async function userVisible(userId: string): Promise<SQL> {
  const memberships = await db.select({ householdId: householdMembers.householdId, role: householdMembers.role })
    .from(householdMembers).where(eq(householdMembers.userId, userId));
  const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
  const uuidOrNull = (value: SQL) => sql`case when (${value}) ~* ${uuidPattern} then (${value})::uuid end`;
  const ruleId = uuidOrNull(sql`${notifications.metadata}->>'recurringId'`);
  const goalId = uuidOrNull(sql`${notifications.metadata}->>'goalId'`);
  const viewers = memberships.flatMap(({ householdId, role }) => {
    if (!householdId || !isHouseholdRole(role) || HOUSEHOLD_NOTIFICATION_EXCLUDED_ROLES.has(role)) return [];
    const actor: HouseholdContext = { householdId, role, userId };
    const currentRecipient = and(
      eq(notifications.householdId, householdId),
      // Recheck the role in the same statement as the row read or update.
      sql`exists (select 1 from ${householdMembers}
        where ${householdMembers.householdId} = ${notifications.householdId}
          and ${householdMembers.userId} = ${notifications.userId} and ${householdMembers.role} = ${role})`,
    );
    return [{ actor, currentRecipient }];
  });
  const sourceVisible = (predicate: (actor: HouseholdContext) => SQL) =>
    or(...viewers.map(({ actor, currentRecipient }) => and(currentRecipient, predicate(actor)))) ?? sql`false`;

  const recurringVisible = sourceVisible(actor => sql`exists (select 1 from ${recurringTransactions}
    where ${recurringTransactions.id} = (${ruleId}) and ${visibleRulePredicate(actor)})`);
  const goalVisible = sourceVisible(actor => sql`exists (select 1 from ${goals}
    where ${goals.id} = (${goalId}) and ${visibleGoalProgressSources(actor)})`);

  // Weekly summaries retain aggregate counts without a source roster. Keep
  // their membership rule separate from individually attributable progress.
  const weeklyGoalSummary = sql`coalesce((
    ${notifications.type} = ${NOTIFICATION_TYPES.GOAL_PROGRESS}
    and ${notifications.householdId} is not null
    and ${notifications.metadata}->>'reportType' = 'weekly'
    and (${notifications.metadata}->>'goalId') is null
    and ${notifications.actionUrl} = '/goals'
  ), false)`;

  return and(
    sql`coalesce(${notifications.metadata}->>'internalBudgetDeliveryClaim','false') <> 'true'`,
    sql`(${notifications.householdId} is null or exists (select 1 from ${householdMembers}
      where ${householdMembers.householdId} = ${notifications.householdId}
        and ${householdMembers.userId} = ${notifications.userId}))`,
    sql`(${notifications.type} <> ${NOTIFICATION_TYPES.RECURRING_DUE} or ${recurringVisible})`,
    sql`(
      ${notifications.type} not in (${NOTIFICATION_TYPES.GOAL_PROGRESS}, ${NOTIFICATION_TYPES.GOAL_ACHIEVED})
      or ${weeklyGoalSummary} or ${goalVisible}
    )`,
  )!;
}

/**
 * NotificationRepository
 *
 * Data access layer for notifications table.
 * Handles CRUD operations and deduplication.
 */
class NotificationRepository {
  /**
   * Create a notification with dedupe check
   * Returns null if dedupe key already exists (duplicate)
   */
  async create(data: InsertNotification): Promise<Notification | null> {
    try {
      const [notification] = await db
        .insert(notifications)
        .values(data)
        .returning();
      return notification;
    } catch (error: unknown) {
      // Handle unique constraint violation for dedupe_key
      if (isPostgresError(error, "23505", "dedupe")) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Create a notification inside the caller's transaction. A row with the same
   * dedupe key makes this a no-op (null) without aborting that transaction.
   */
  async createInTransaction(tx: TransactionType, data: InsertNotification): Promise<Notification | null> {
    const [notification] = await tx.insert(notifications).values(data).onConflictDoNothing().returning();
    return notification ?? null;
  }

  /**
   * Find notifications for a user with pagination
   */
  async findByUser(
    userId: string,
    options?: {
      limit?: number;
      offset?: number;
      unreadOnly?: boolean;
      includeArchived?: boolean;
    }
  ): Promise<Notification[]> {
    const limit = options?.limit ?? 20;
    const offset = options?.offset ?? 0;

    const conditions = [eq(notifications.userId, userId), await userVisible(userId)];

    if (options?.unreadOnly) {
      conditions.push(eq(notifications.isRead, false));
    }

    if (!options?.includeArchived) {
      conditions.push(eq(notifications.isArchived, false));
    }

    return await db
      .select()
      .from(notifications)
      .where(and(...conditions))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(limit)
      .offset(offset);
  }

  /**
   * Get unread count for a user
   */
  async getUnreadCount(userId: string): Promise<number> {
    const [result] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          await userVisible(userId),
          eq(notifications.isRead, false),
          eq(notifications.isArchived, false)
        )
      );
    return result?.count ?? 0;
  }

  /**
   * Mark a single notification as read
   */
  async markAsRead(id: string, userId: string): Promise<Notification | null> {
    const [notification] = await db
      .update(notifications)
      .set({ isRead: true })
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId), await userVisible(userId)))
      .returning();
    return notification || null;
  }

  /**
   * Mark all notifications as read for a user
   */
  async markAllAsRead(userId: string): Promise<number> {
    const result = await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(
          eq(notifications.userId, userId),
          await userVisible(userId),
          eq(notifications.isRead, false),
          eq(notifications.isArchived, false)
        )
      );
    return result.rowCount ?? 0;
  }

  /**
   * Archive a notification (soft delete)
   */
  async archive(id: string, userId: string): Promise<Notification | null> {
    const [notification] = await db
      .update(notifications)
      .set({ isArchived: true })
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId), await userVisible(userId)))
      .returning();
    return notification || null;
  }

  /**
   * Check if a dedupe key exists for a user
   */
  async existsByDedupeKey(userId: string, dedupeKey: string): Promise<boolean> {
    const [result] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          eq(notifications.dedupeKey, dedupeKey)
        )
      )
      .limit(1);
    return !!result;
  }

  /**
   * Find a notification by ID
   */
  async findById(id: string, userId: string): Promise<Notification | null> {
    const [notification] = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId), await userVisible(userId)))
      .limit(1);
    return notification || null;
  }

  /**
   * Delete old archived notifications (retention policy)
   * Returns number of deleted records
   */
  async purgeArchived(olderThanDays: number = 90): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);

    const result = await db
      .delete(notifications)
      .where(
        and(
          eq(notifications.isArchived, true),
          sql`${notifications.createdAt} < ${cutoffDate.toISOString()}`
        )
      );
    return result.rowCount ?? 0;
  }

  /**
   * Auto-archive old read notifications (data minimization)
   * Archives read notifications older than the specified days
   * Returns number of archived records
   */
  async autoArchiveOldRead(olderThanDays: number = 30): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);

    const result = await db
      .update(notifications)
      .set({ isArchived: true })
      .where(
        and(
          eq(notifications.isArchived, false),
          eq(notifications.isRead, true),
          sql`${notifications.createdAt} < ${cutoffDate.toISOString()}`
        )
      );
    return result.rowCount ?? 0;
  }
}

export const notificationRepository = new NotificationRepository();
