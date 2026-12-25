import { accounts, households } from "@shared/schema";
import { sql } from "drizzle-orm";

/**
 * The currency a pension's balance is in: its custody account's, else the
 * household's. For queries that join the holding's household and left-join its
 * account. A stored balance has no currency of its own.
 */
export const pensionCurrencySql = sql<string>`coalesce(${accounts.currency}, ${households.currency}, 'ZMW')`;
