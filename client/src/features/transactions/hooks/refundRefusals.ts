/**
 * FIN-06: which rows the server has refused this member, and when. Kept per
 * query client, so a mark outlives the panel that caused it and never reaches
 * another session.
 */
import type { QueryClient } from "@tanstack/react-query";

/** Stands for every row: a refused search does not say which expenses were lost. */
export const ANY_ROW = "*";

const marks = new WeakMap<QueryClient, ReadonlyMap<string, number>>();
let refusalCount = 0;

/** Taken when a request starts, to tell refusals before it from those after. */
export const refusalClock = (): number => refusalCount;

export function markRefused(client: QueryClient, rowIds: string[]): void {
  refusalCount += 1;
  const added = rowIds.map((id): [string, number] => [id, refusalCount]);
  marks.set(client, new Map([...(marks.get(client) ?? []), ...added]));
}

/** An accepted read lifts the marks of the rows it covers, unless they were refused after it started. */
export function clearRefused(client: QueryClient, rowIds: string[], startedAt: number): void {
  const kept = [...(marks.get(client) ?? [])].filter(([id, refusedAt]) => refusedAt > startedAt || !rowIds.includes(id));
  marks.set(client, new Map(kept));
}

export function wasRefusedSince(client: QueryClient, rowIds: string[], startedAt: number): boolean {
  return [ANY_ROW, ...rowIds].some(id => (marks.get(client)?.get(id) ?? 0) > startedAt);
}
