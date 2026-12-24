/**
 * Categories Operations Controller
 *
 * HTTP handlers for category seed and reorder operations.
 * Split from main controller to maintain <500 LOC limit.
 *
 * @module modules/categories/categories.operations.controller
 */

import { householdMembers, households } from "@shared/schema";
import { and, eq } from "drizzle-orm";
import { Request, Response, NextFunction } from "express";
import { categoryGroupRepository } from "../../repositories/CategoryGroupRepository";
import { categoryRepository } from "../../repositories/CategoryRepository";
import { logger } from "../../utils/logger";
import { z } from "zod";
import { success, created, noContent } from "../../core/http";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../core/errors";
import { can } from "../../core/authz/capabilities";
import { businessAuditService } from "../../services/BusinessAuditService";
import { seedDefaultCategories } from "../../seed";
import { withTransaction } from "../../utils/withTransaction";

// Reorder schemas
const reorderCategoriesSchema = z.object({
  groupId: z.string().uuid().optional(),
  categoryIds: z.array(z.string().uuid()).min(1),
});

const reorderGroupsSchema = z.object({
  groupIds: z.array(z.string().uuid()).min(1),
});

export const categoriesOperationsController = {
  /**
   * Seed default categories for a new household
   * POST /api/categories/seed
   */
  async seedDefaults(req: Request, res: Response, next: NextFunction) {
    try {
      const { householdId, userId } = req.householdContext!;
      const seeded = await withTransaction(async (tx) => {
        // Match the seed helper's lock strength before reading the live grant or tree.
        const [household] = await tx.select({ id: households.id }).from(households)
          .where(eq(households.id, householdId)).for("update");
        if (!household) throw new NotFoundError("Household not found");

        const [membership] = await tx.select({ role: householdMembers.role }).from(householdMembers)
          .where(and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId)))
          .for("share");
        if (!can(membership?.role, "household.policy.write")) {
          throw new ForbiddenError("Category seeding requires owner or admin access");
        }

        const existingCategories = await categoryRepository.findByHousehold(householdId, tx);
        if (existingCategories.length > 0) {
          throw new ConflictError("Categories already exist for this household");
        }

        // The helper retains the groups-only conflict and shares this transaction.
        await seedDefaultCategories(householdId, tx);
        const categories = await categoryRepository.findByHousehold(householdId, tx);
        const groups = await categoryGroupRepository.findByHousehold(householdId, tx);
        await businessAuditService.log({
          tx,
          householdId,
          userId,
          action: "CREATE",
          entityType: "category_seed",
          entityId: household.id,
          details: { action: "seed_defaults", categoryCount: categories.length, groupCount: groups.length },
          ipAddress: businessAuditService.getIpAddress(req),
        });
        return { categories, groups };
      });

      logger.info("Seeded default categories", {
        householdId,
        categoryCount: seeded.categories.length,
        groupCount: seeded.groups.length,
      });
      return created(res, seeded);
    } catch (error) {
      next(error);
    }
  },

  /**
   * Reorder categories
   * PUT /api/categories/reorder
   */
  async reorderCategories(req: Request, res: Response, next: NextFunction) {
    try {
      const { householdId } = req.householdContext!;
      const userId = req.user!.id;

      const parseResult = reorderCategoriesSchema.safeParse(req.body);
      if (!parseResult.success) {
        throw new ValidationError(
          "Invalid request data",
          parseResult.error.errors,
        );
      }

      const { categoryIds, groupId } = parseResult.data;
      await withTransaction(async tx => {
        await categoryRepository.lockUpdateContext(householdId, userId, tx);
        if (groupId && !(await categoryGroupRepository.findByIdAndHousehold(groupId, householdId, tx))) {
          throw new NotFoundError("Category group not found");
        }
        const positions = groupId
          ? await categoryRepository.reorderVisibleSlots(householdId, groupId, categoryIds, tx)
          : await categoryRepository.reorder(householdId, categoryIds, tx);
        if (positions.length === 0) return;

        await businessAuditService.log({
          tx,
          householdId,
          userId,
          action: "UPDATE",
          entityType: "category_order",
          entityId: householdId,
          details: { action: "reorder_categories", ...(groupId && { groupId }), positions },
          ipAddress: businessAuditService.getIpAddress(req),
        });
      });

      return noContent(res);
    } catch (error) {
      next(error);
    }
  },

  /**
   * Reorder category groups
   * PUT /api/categories/groups/reorder
   */
  async reorderGroups(req: Request, res: Response, next: NextFunction) {
    try {
      const { householdId } = req.householdContext!;
      const userId = req.user!.id;

      const parseResult = reorderGroupsSchema.safeParse(req.body);
      if (!parseResult.success) {
        throw new ValidationError(
          "Invalid request data",
          parseResult.error.errors,
        );
      }

      const { groupIds } = parseResult.data;

      await withTransaction(async tx => {
        await categoryRepository.lockUpdateContext(householdId, userId, tx);
        const positions = await categoryGroupRepository.reorder(householdId, groupIds, tx);
        if (positions.length === 0) return;

        await businessAuditService.log({
          tx,
          householdId,
          userId,
          action: "UPDATE",
          entityType: "category_group_order",
          entityId: householdId,
          details: { action: "reorder_groups", positions },
          ipAddress: businessAuditService.getIpAddress(req),
        });
      });

      return noContent(res);
    } catch (error) {
      next(error);
    }
  },
};
