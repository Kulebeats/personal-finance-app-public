import { and, eq } from "drizzle-orm";
import { db } from "../db";
import {
  categoryGroups,
  type CategoryGroup,
  type InsertCategoryGroup,
} from "@shared/schema";
import { withTransaction, type TransactionType } from "../utils/withTransaction";
import { NotFoundError } from "../core/errors";

export class CategoryGroupRepository {
  async findByHousehold(householdId: string, tx?: TransactionType): Promise<CategoryGroup[]> {
    return await (tx ?? db)
      .select()
      .from(categoryGroups)
      .where(eq(categoryGroups.householdId, householdId))
      .orderBy(categoryGroups.displayOrder);
  }

  async findByIdAndHousehold(
    id: string,
    householdId: string,
    tx?: TransactionType,
  ): Promise<CategoryGroup | undefined> {
    const query = (tx ?? db)
      .select()
      .from(categoryGroups)
      .where(
        and(
          eq(categoryGroups.id, id),
          eq(categoryGroups.householdId, householdId)
        )
      )
      .limit(1);
    const [group] = await (tx ? query.for("share") : query);
    return group;
  }

  async findByIdAndHouseholdForUpdate(
    id: string,
    householdId: string,
    tx: TransactionType,
  ): Promise<CategoryGroup | undefined> {
    const [group] = await tx.select().from(categoryGroups)
      .where(and(eq(categoryGroups.id, id), eq(categoryGroups.householdId, householdId)))
      .for("update");
    return group;
  }

  async create(data: InsertCategoryGroup, tx: TransactionType): Promise<CategoryGroup> {
    const result = await tx.insert(categoryGroups).values(data).returning();
    return result[0];
  }

  async update(
    id: string,
    householdId: string,
    data: Partial<CategoryGroup>,
    tx: TransactionType,
  ): Promise<CategoryGroup | undefined> {
    const result = await tx
      .update(categoryGroups)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(categoryGroups.id, id), eq(categoryGroups.householdId, householdId)))
      .returning();
    return result[0];
  }

  /**
   * Reorder category groups atomically within a household.
   *
   * SCP-335: previously the controller looped findByIdAndHousehold + update
   * with no transaction, so a failure mid-loop left a partially reordered set.
   * This wraps every ownership re-check and displayOrder write in one
   * transaction (rolls back on any error) and scopes each write by householdId
   * so a caller cannot reorder another household's groups.
   */
  async reorder(householdId: string, orderedIds: string[]): Promise<void> {
    await withTransaction(async (tx) => {
      for (let i = 0; i < orderedIds.length; i++) {
        const result = await tx
          .update(categoryGroups)
          .set({ displayOrder: i, updatedAt: new Date() })
          .where(
            and(
              eq(categoryGroups.id, orderedIds[i]),
              eq(categoryGroups.householdId, householdId)
            )
          )
          .returning();

        if (result.length === 0) {
          throw new NotFoundError(
            `Category group not found: ${orderedIds[i]}`
          );
        }
      }
    });
  }
}

export const categoryGroupRepository = new CategoryGroupRepository();
