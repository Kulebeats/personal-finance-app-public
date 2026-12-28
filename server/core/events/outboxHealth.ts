import { sql } from "drizzle-orm";
import { outboxEvents } from "@shared/schema";
import { db } from "../../db";

/** The processor polls every few seconds, so work due for longer than this is not being delivered. */
export const OUTBOX_DELAY_SECONDS = 300;

/**
 * Operator indicators for the outbox (OPS-003, R14.3). It has no row in the
 * run journal, so without these a security e-mail that failed for good, or was
 * never sent, shows nowhere. Counts only: no recipient, payload or household.
 */
export interface OutboxHealth {
  /** Events due now, a claim whose lease ran out included. */
  readonly due: number;
  readonly oldestDueSeconds: number | null;
  readonly delayed: boolean;
  /** Retries used up; nothing sends these again by itself. */
  readonly undeliverable: number;
  /** An e-mail was started and its result never recorded; never resent, because it may have arrived. */
  readonly outcomeUnknown: number;
  /** Claimed by a process that stopped; only security notices hold a lease that frees them. */
  readonly abandoned: number;
}

const dueAt = sql`CASE
  WHEN ${outboxEvents.status} IN ('pending', 'failed') THEN COALESCE(${outboxEvents.nextRetryAt}, ${outboxEvents.createdAt})
  WHEN ${outboxEvents.status} = 'processing' THEN ${outboxEvents.dispatchLeaseUntil}
END`;
const longAgo = sql`now() - make_interval(secs => ${OUTBOX_DELAY_SECONDS})`;

export async function readOutboxHealth(): Promise<OutboxHealth> {
  const [row] = await db.select({
    due: sql<number>`(count(*) FILTER (WHERE ${dueAt} <= now()))::int`,
    oldestDueSeconds: sql<number | null>`(EXTRACT(EPOCH FROM now() - min(${dueAt}) FILTER (WHERE ${dueAt} <= now())))::int`,
    undeliverable: sql<number>`(count(*) FILTER (WHERE ${outboxEvents.status} = 'dead_letter'))::int`,
    outcomeUnknown: sql<number>`(count(*) FILTER (WHERE ${outboxEvents.status} = 'unknown' AND ${outboxEvents.dispatchStartedAt} <= ${longAgo}))::int`,
    abandoned: sql<number>`(count(*) FILTER (WHERE ${outboxEvents.status} = 'processing'
      AND ${outboxEvents.dispatchLeaseUntil} IS NULL AND ${outboxEvents.updatedAt} <= ${longAgo}))::int`,
  }).from(outboxEvents);
  return { ...row, delayed: row.oldestDueSeconds !== null && row.oldestDueSeconds > OUTBOX_DELAY_SECONDS };
}
