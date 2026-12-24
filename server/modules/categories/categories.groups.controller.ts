/**
 * Categories Module - Groups Controller
 *
 * HTTP handlers for category groups.
 * Split from main controller to comply with 500 LOC limit (CLAUDE.md Rule 2).
 *
 * @module modules/categories/groups-controller
 */

import type { CategoryGroup } from "@shared/schema";
import { Request, Response, NextFunction } from "express";
import { categoryGroupRepository } from "../../repositories/CategoryGroupRepository";
import { categoryRepository } from "../../repositories/CategoryRepository";
import { logger } from "../../utils/logger";
import { success, created } from "../../core/http";
import {
  ValidationError,
  NotFoundError,
  ConflictError,
} from "../../core/errors";
import { businessAuditService } from "../../services/BusinessAuditService";
import { withTransaction, type TransactionType } from "../../utils/withTransaction";
import {
  createCategoryGroupSchema,
  updateCategoryGroupSchema,
} from "./categories.validation";

/**
 * Check for duplicate category group name (case-insensitive)
 * Throws ConflictError if duplicate found
 */
async function checkDuplicateGroupName(
  householdId: string,
  name: string,
  excludeId?: string,
  tx?: TransactionType,
): Promise<CategoryGroup[]> {
  const existing = await categoryGroupRepository.findByHousehold(householdId, tx);
  const duplicate = existing.find(
    (g) =>
      g.name.toLowerCase() === name.toLowerCase() &&
      g.id !== excludeId &&
      !g.isArchived
  );
  if (duplicate) {
    throw new ConflictError(
      `Category group "${name}" already exists in this household`
    );
  }
  return existing;
}

function groupSettings(group: CategoryGroup) {
  const { name, type, budgetMode, isArchived } = group;
  return { name, type, budgetMode, isArchived };
}

async function writeGroup(
  req: Request,
  action: "UPDATE" | "DELETE" | "RESTORE",
  updates: Partial<ReturnType<typeof groupSettings>>,
) {
  const { householdId, userId } = req.householdContext!;
  const { id } = req.params;
  return withTransaction(async (tx) => {
    await categoryRepository.lockUpdateContext(householdId, userId, tx);
    const existing = await categoryGroupRepository.findByIdAndHouseholdForUpdate(id, householdId, tx);
    if (!existing) throw new NotFoundError("Category group not found");

    if (updates.name && updates.name.toLowerCase() !== existing.name.toLowerCase()) {
      await checkDuplicateGroupName(householdId, updates.name, existing.id, tx);
    }

    const oldValue = groupSettings(existing);
    const unchanged = Object.entries(updates).every(
      ([field, value]) => value === undefined || value === oldValue[field as keyof typeof oldValue],
    );
    if (unchanged) return existing;

    const group = await categoryGroupRepository.update(existing.id, householdId, updates, tx);
    if (!group) throw new NotFoundError("Category group not found");

    const audit = {
      tx, householdId, userId, entityType: "category_group" as const, entityId: group.id,
      ipAddress: businessAuditService.getIpAddress(req),
    };
    const newValue = groupSettings(group);
    if (action === "UPDATE") {
      await businessAuditService.logUpdate({ ...audit, oldValue, newValue });
    } else if (action === "DELETE") {
      await businessAuditService.logDelete({ ...audit, oldValue, metadata: { name: group.name, newValue } });
    } else {
      await businessAuditService.log({ ...audit, action, details: { name: group.name, oldValue, newValue } });
    }
    return group;
  });
}

export const categoryGroupsController = {
  /**
   * List all category groups for a household
   * GET /api/categories/groups
   */
  async listGroups(req: Request, res: Response, next: NextFunction) {
    try {
      const { householdId } = req.householdContext!;
      const groups = await categoryGroupRepository.findByHousehold(householdId);
      return success(res, { groups });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Create a new category group
   * POST /api/categories/groups
   */
  async createGroup(req: Request, res: Response, next: NextFunction) {
    try {
      const { householdId, userId } = req.householdContext!;
      const parseResult = createCategoryGroupSchema.safeParse(req.body);
      if (!parseResult.success) {
        throw new ValidationError(
          "Invalid request data",
          parseResult.error.errors,
        );
      }

      const input = parseResult.data;
      const group = await withTransaction(async (tx) => {
        await categoryRepository.lockUpdateContext(householdId, userId, tx);
        const existing = await checkDuplicateGroupName(householdId, input.name, undefined, tx);
        const displayOrder = existing.reduce((max, row) => Math.max(max, row.displayOrder || 0), 0) + 1;
        const saved = await categoryGroupRepository.create({
          householdId,
          ...input,
          displayOrder,
        }, tx);

        await businessAuditService.logCreate({
          tx,
          householdId,
          userId,
          entityType: "category_group",
          entityId: saved.id,
          newValue: { name: saved.name, type: saved.type },
          ipAddress: businessAuditService.getIpAddress(req),
        });
        return saved;
      });

      logger.info("Created category group", { householdId, groupId: group.id });
      return created(res, { group });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Update an existing category group
   * PUT /api/categories/groups/:id
   */
  async updateGroup(req: Request, res: Response, next: NextFunction) {
    try {
      const parseResult = updateCategoryGroupSchema.safeParse(req.body);
      if (!parseResult.success) {
        throw new ValidationError(
          "Invalid request data",
          parseResult.error.errors,
        );
      }

      const { name, type, budgetMode, isArchived } = parseResult.data;
      const group = await writeGroup(req, "UPDATE", { name, type, budgetMode, isArchived });
      return success(res, { group });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Delete (archive) a category group
   * DELETE /api/categories/groups/:id
   */
  async deleteGroup(req: Request, res: Response, next: NextFunction) {
    try {
      const group = await writeGroup(req, "DELETE", { isArchived: true });
      return success(res, { group });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Restore an archived category group
   * PUT /api/categories/groups/:id/restore
   */
  async restoreGroup(req: Request, res: Response, next: NextFunction) {
    try {
      const group = await writeGroup(req, "RESTORE", { isArchived: false });
      return success(res, { group });
    } catch (error) {
      next(error);
    }
  },
};
