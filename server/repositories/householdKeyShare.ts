import { eq } from "drizzle-orm";
import { households } from "@shared/schema";
import type { TransactionType } from "../utils/withTransaction";

/**
 * Hold the household before changing one of its rows. The write's audit row
 * takes the same key share when it is inserted, and erasure locks the household
 * before its rows, so taking it last could deadlock the two.
 */
export async function holdHousehold(tx: TransactionType, householdId: string): Promise<void> {
  await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for("key share");
}
