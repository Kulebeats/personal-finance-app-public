import { sql } from "drizzle-orm";
import { outboxEvents } from "@shared/schema";
import { db } from "../../db";
import { EventTypes } from "./eventTypes";

/** The processor polls every few seconds, so work due for longer than this is not being delivered. */
export const OUTBOX_DELAY_SECONDS = 300;

/**
 * Operator indicators for the outbox (OPS-003, R14.3). It has no row in the
 * run journal, so without these a security e-mail that failed for good, or was
 * never sent, shows nowhere. Counts only: no recipient, payload or household.
 */
export interface OutboxHealth {
  /** Events the worker would pick up now. */
  readonly due: number;
  readonly oldestDueSeconds: number | null;
  readonly delayed: boolean;
  /** Retries used up; nothing sends these again by itself. */
  readonly undeliverable: number;
  /** An e-mail was started and its result never recorded; never resent, because it may have arrived. */
  readonly outcomeUnknown: number;
  /** Unfinished, untouched for a while, and in no state the worker picks up again, such as a claim without a lease. */
  readonly stalled: number;
}

/** The worker ignores the creation time, so an event stamped ahead of the database clock is due already. */
const queuedAt = sql`LEAST(${outboxEvents.createdAt}, now())`;
/** When an event became selectable, by the rules of outboxEventService.getPendingEvents; null when it never is. */
const dueAt = sql`CASE
  WHEN ${outboxEvents.eventType} <> ${EventTypes.SECURITY_NOTICE_REQUESTED} THEN CASE ${outboxEvents.status}
    WHEN 'pending' THEN ${queuedAt} WHEN 'failed' THEN ${outboxEvents.nextRetryAt} END
  WHEN ${outboxEvents.dispatchStartedAt} IS NOT NULL THEN NULL
  WHEN ${outboxEvents.status} IN ('pending', 'failed') THEN COALESCE(${outboxEvents.nextRetryAt}, ${queuedAt})
  WHEN ${outboxEvents.status} = 'processing' THEN ${outboxEvents.dispatchLeaseUntil}
END`;
const longAgo = sql`now() - make_interval(secs => ${OUTBOX_DELAY_SECONDS})`;

export async function readOutboxHealth(): Promise<OutboxHealth> {
  const [row] = await db.select({
    due: sql<number>`(count(*) FILTER (WHERE ${dueAt} <= now()))::int`,
    oldestDueSeconds: sql<number | null>`(EXTRACT(EPOCH FROM now() - min(${dueAt}) FILTER (WHERE ${dueAt} <= now())))::int`,
    undeliverable: sql<number>`(count(*) FILTER (WHERE ${outboxEvents.status} = 'dead_letter'))::int`,
    outcomeUnknown: sql<number>`(count(*) FILTER (WHERE ${outboxEvents.status} = 'unknown' AND ${outboxEvents.dispatchStartedAt} <= ${longAgo}))::int`,
    stalled: sql<number>`(count(*) FILTER (WHERE ${outboxEvents.status} IN ('pending', 'failed', 'processing')
      AND ${dueAt} IS NULL AND COALESCE(${outboxEvents.updatedAt}, ${outboxEvents.createdAt}) <= ${longAgo}))::int`,
  }).from(outboxEvents);
  return { ...row, delayed: row.oldestDueSeconds !== null && row.oldestDueSeconds > OUTBOX_DELAY_SECONDS };
}
