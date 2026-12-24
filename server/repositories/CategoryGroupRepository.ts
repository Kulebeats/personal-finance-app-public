import { and, asc, eq, inArray } from "drizzle-orm";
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
  async reorder(householdId: string, orderedIds: string[], externalTx?: TransactionType) {
    const operation = async (tx: TransactionType) => {
      const finalOrder = new Map(orderedIds.map((id, index) => [id.toLowerCase(), index]));
      if (finalOrder.size === 0) return [];

      const previous = await tx.select({ id: categoryGroups.id, displayOrder: categoryGroups.displayOrder })
        .from(categoryGroups)
        .where(and(eq(categoryGroups.householdId, householdId), inArray(categoryGroups.id, [...finalOrder.keys()])))
        .orderBy(asc(categoryGroups.id))
        .for("no key update");

      for (const [displayOrder, id] of orderedIds.entries()) {
        const [updated] = await tx.update(categoryGroups).set({ displayOrder, updatedAt: new Date() })
          .where(and(eq(categoryGroups.id, id), eq(categoryGroups.householdId, householdId)))
          .returning({ id: categoryGroups.id });
        if (!updated) throw new NotFoundError(`Category group not found: ${id}`);
      }

      return previous.flatMap(({ id, displayOrder: before }) => {
        const after = finalOrder.get(id)!;
        return before === after ? [] : [{ id, before, after }];
      });
    };
    return externalTx ? operation(externalTx) : withTransaction(operation);
  }
}

export const categoryGroupRepository = new CategoryGroupRepository();
