/**
 * Filter Presets Module - Service Layer
 *
 * Business logic for saving and managing filter presets.
 * Allows users to save frequently used filter combinations.
 *
 * @module modules/filter-presets/filter-presets.service
 */

import { eq, and, desc, sql } from "drizzle-orm";
import { db } from "../../db";
import { filterPresets, type FilterPreset } from "@shared/schema";
import { NotFoundError, ConflictError } from "../../core/errors";
import { logger } from "../../utils/logger";
import { holdHousehold } from "../../repositories/householdKeyShare";
import { businessAuditService } from "../../services/BusinessAuditService";
import {
  withTransaction,
  type TransactionType,
} from "../../utils/withTransaction";
import { isPostgresError } from "../../utils/postgresError";

const DEFAULT_INDEX_NAME = "filter_presets_one_default_per_scope";
const FILTER_PRESET_DEFAULT_LOCK_NAMESPACE = 0x66707273; // "fprs"

function isDefaultScopeUniqueViolation(error: unknown): boolean {
  return isPostgresError(error, "23505", DEFAULT_INDEX_NAME);
}

function translateDefaultScopeError(error: unknown): never {
  if (isDefaultScopeUniqueViolation(error)) {
    throw new ConflictError(
      "Default filter preset was changed by another request. Please retry.",
    );
  }
  throw error;
}

const NAME_INDEX_NAME = "filter_presets_name_unique_per_scope";

function isNameUniqueViolation(error: unknown): boolean {
  return isPostgresError(error, "23505", NAME_INDEX_NAME);
}

// The read-then-insert name check above the inserts gives a friendly error on
// the common path; the unique index is the backstop for concurrent writers,
// and this translates its 23505 into the same 409 contract.
function translatePresetWriteError(error: unknown, name?: string): never {
  if (isNameUniqueViolation(error)) {
    throw new ConflictError(
      name
        ? `A preset named "${name}" already exists in this context`
        : "A preset with this name already exists in this context",
    );
  }
  translateDefaultScopeError(error);
}

/** What the audit row keeps: how many filters a preset has, never which. */
function auditValue(preset: FilterPreset) {
  return {
    name: preset.name,
    context: preset.context,
    isDefault: preset.isDefault,
    isShared: preset.isShared,
    filterKeyCount:
      preset.filters && typeof preset.filters === "object"
        ? Object.keys(preset.filters).length
        : 0,
  };
}

export interface CreateFilterPresetInput {
  householdId: string;
  userId: string;
  name: string;
  context: "transactions" | "reports" | "budget" | "cashflow";
  filters: Record<string, unknown>;
  isDefault?: boolean;
  isShared?: boolean;
}

export interface UpdateFilterPresetInput {
  name?: string;
  filters?: Record<string, unknown>;
  isDefault?: boolean;
  isShared?: boolean;
}

export class FilterPresetsService {
  private async lockDefaultScope(
    tx: TransactionType,
    householdId: string,
    userId: string,
    context: string,
  ): Promise<void> {
    const lockKey = `${householdId}:${userId}:${context}`;
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${FILTER_PRESET_DEFAULT_LOCK_NAMESPACE}::int4, hashtext(${lockKey}))`,
    );
  }

  private async clearDefaultScope(
    tx: TransactionType,
    householdId: string,
    userId: string,
    context: string,
  ): Promise<void> {
    await tx
      .update(filterPresets)
      .set({ isDefault: false, updatedAt: new Date() })
      .where(
        and(
          eq(filterPresets.householdId, householdId),
          eq(filterPresets.userId, userId),
          eq(filterPresets.context, context),
          eq(filterPresets.isDefault, true),
        ),
      );
  }

  /** The preset, if this user owns it. Someone else's reads as not found. */
  private async findOwned(
    tx: TransactionType,
    id: string,
    householdId: string,
    userId: string,
    lock = false,
  ): Promise<FilterPreset> {
    const query = tx
      .select()
      .from(filterPresets)
      .where(
        and(
          eq(filterPresets.id, id),
          eq(filterPresets.householdId, householdId),
          eq(filterPresets.userId, userId),
        ),
      );
    const [preset] = await (lock ? query.for("update") : query);
    if (!preset) throw new NotFoundError("Filter preset not found");
    return preset;
  }

  /**
   * List all presets for a user in a specific context
   */
  async listPresets(
    householdId: string,
    userId: string,
    context?: string,
  ): Promise<FilterPreset[]> {
    const conditions = [eq(filterPresets.householdId, householdId)];

    // Include user's own presets and shared household presets
    // For simplicity, we'll filter shared presets in memory
    if (context) {
      conditions.push(eq(filterPresets.context, context));
    }

    const results = await db
      .select()
      .from(filterPresets)
      .where(and(...conditions))
      .orderBy(desc(filterPresets.createdAt));

    // Filter to show user's own presets and shared presets from others
    return results.filter(
      (preset) => preset.userId === userId || preset.isShared,
    );
  }

  /**
   * Get a specific preset by ID
   */
  async getPresetById(
    id: string,
    householdId: string,
    userId: string,
  ): Promise<FilterPreset> {
    const [preset] = await db
      .select()
      .from(filterPresets)
      .where(
        and(
          eq(filterPresets.id, id),
          eq(filterPresets.householdId, householdId),
        ),
      );

    if (!preset) {
      throw new NotFoundError("Filter preset not found");
    }

    // Check access - user can see their own or shared presets
    if (preset.userId !== userId && !preset.isShared) {
      throw new NotFoundError("Filter preset not found");
    }

    return preset;
  }

  /**
   * Create a new filter preset. It commits with its audit row or not at all.
   */
  async createPreset(data: CreateFilterPresetInput, ipAddress?: string): Promise<FilterPreset> {
    const { householdId, userId, name, context, filters, isDefault, isShared } =
      data;

    const createIn = async (tx: TransactionType): Promise<FilterPreset> => {
      // Check for duplicate name in same context for this user
      const existing = await tx
        .select()
        .from(filterPresets)
        .where(
          and(
            eq(filterPresets.householdId, householdId),
            eq(filterPresets.userId, userId),
            eq(filterPresets.context, context),
            eq(filterPresets.name, name),
          ),
        );

      if (existing.length > 0) {
        throw new ConflictError(
          `A preset named "${name}" already exists in this context`,
        );
      }

      if (isDefault) {
        await this.clearDefaultScope(tx, householdId, userId, context);
      }

      const [preset] = await tx
        .insert(filterPresets)
        .values({
          householdId,
          userId,
          name,
          context,
          filters,
          isDefault: isDefault ?? false,
          isShared: isShared ?? false,
        })
        .returning();

      await businessAuditService.logCreate({
        tx, householdId, userId, entityType: "filter_preset", entityId: preset.id,
        newValue: auditValue(preset), ipAddress,
      });

      logger.info("Created filter preset", {
        presetId: preset.id,
        householdId,
        userId,
        context,
        name,
      });

      return preset;
    };

    try {
      return await withTransaction(async (tx) => {
        await holdHousehold(tx, householdId);
        if (isDefault) {
          await this.lockDefaultScope(tx, householdId, userId, context);
        }
        return createIn(tx);
      });
    } catch (error) {
      translatePresetWriteError(error, name);
    }
  }

  /**
   * Update an existing preset
   */
  async updatePreset(
    id: string,
    householdId: string,
    userId: string,
    data: UpdateFilterPresetInput,
    ipAddress?: string,
  ): Promise<FilterPreset> {
    try {
      return await withTransaction(async (tx) => {
        await holdHousehold(tx, householdId);
        // The default lock comes before any preset row. Taken the other way
        // round, two requests setting a default could wait on each other.
        if (data.isDefault === true) {
          const { context } = await this.findOwned(tx, id, householdId, userId);
          await this.lockDefaultScope(tx, householdId, userId, context);
        }
        const existing = await this.findOwned(tx, id, householdId, userId, true);

        // Check for duplicate name if name is being changed
        if (data.name && data.name !== existing.name) {
          const duplicate = await tx
            .select()
            .from(filterPresets)
            .where(
              and(
                eq(filterPresets.householdId, householdId),
                eq(filterPresets.userId, userId),
                eq(filterPresets.context, existing.context),
                eq(filterPresets.name, data.name),
              ),
            );

          if (duplicate.length > 0) {
            throw new ConflictError(
              `A preset named "${data.name}" already exists in this context`,
            );
          }
        }

        // If setting as default, clear and set inside the same transaction.
        if (data.isDefault === true) {
          await this.clearDefaultScope(tx, householdId, userId, existing.context);
        }

        const [updated] = await tx
          .update(filterPresets)
          .set({
            ...data,
            updatedAt: new Date(),
          })
          .where(eq(filterPresets.id, id))
          .returning();

        await businessAuditService.logUpdate({
          tx, householdId, userId, entityType: "filter_preset", entityId: id,
          oldValue: auditValue(existing), newValue: auditValue(updated), ipAddress,
        });

        logger.info("Updated filter preset", { presetId: id, householdId });

        return updated;
      });
    } catch (error) {
      translatePresetWriteError(error, data.name);
    }
  }

  /**
   * Delete a preset
   */
  async deletePreset(
    id: string,
    householdId: string,
    userId: string,
    ipAddress?: string,
  ): Promise<void> {
    await withTransaction(async (tx) => {
      await holdHousehold(tx, householdId);
      const existing = await this.findOwned(tx, id, householdId, userId, true);
      await tx.delete(filterPresets).where(eq(filterPresets.id, id));
      await businessAuditService.logDelete({
        tx, householdId, userId, entityType: "filter_preset", entityId: id,
        oldValue: auditValue(existing), ipAddress,
      });
    });

    logger.info("Deleted filter preset", { presetId: id, householdId });
  }

  /**
   * Get the default preset for a user in a specific context
   */
  async getDefaultPreset(
    householdId: string,
    userId: string,
    context: string,
  ): Promise<FilterPreset | null> {
    const [preset] = await db
      .select()
      .from(filterPresets)
      .where(
        and(
          eq(filterPresets.householdId, householdId),
          eq(filterPresets.userId, userId),
          eq(filterPresets.context, context),
          eq(filterPresets.isDefault, true),
        ),
      );

    return preset ?? null;
  }
}

export const filterPresetsService = new FilterPresetsService();
