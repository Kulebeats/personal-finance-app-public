/**
 * FIN-06: the last refusal for each row in this session. A fresh read can
 * replace what the panel shows, but cannot make an older write reply current.
 */
import type { QueryClient } from "@tanstack/react-query";

/** Stands for every row: a refused search does not say which expenses were lost. */
export const ANY_ROW = "*";

const marks = new WeakMap<QueryClient, Map<string, number>>();
let refusalCount = 0;

/** Taken when a request starts, to tell refusals before it from those after. */
export const refusalClock = (): number => refusalCount;

export function markRefused(client: QueryClient, rowIds: string[]): void {
  let refusals = marks.get(client);
  if (!refusals) {
    refusals = new Map();
    marks.set(client, refusals);
  }
  const refusedAt = ++refusalCount;
  for (const id of rowIds) refusals.set(id, refusedAt);
}

export function wasRefusedSince(client: QueryClient, rowIds: string[], startedAt: number): boolean {
  const refusals = marks.get(client);
  return [ANY_ROW, ...rowIds].some(id => (refusals?.get(id) ?? 0) > startedAt);
}
