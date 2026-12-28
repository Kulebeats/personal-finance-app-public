import type { WeeklyRecapHistoryData } from "@shared/weekly-recap";
import { daysBetween, type RecapWeek } from "./recap-week";

type RecapHistoryEntry = WeeklyRecapHistoryData["history"][number];
interface SlotFit { days: number; pairs: ReadonlyArray<readonly [RecapWeek, RecapHistoryEntry]> }

function overlapDays(week: RecapWeek, capture: RecapHistoryEntry): number {
  const from = week.from > capture.weekStart ? week.from : capture.weekStart;
  const to = week.to < capture.weekEnd ? week.to : capture.weekEnd;
  return from <= to ? daysBetween(from, to) + 1 : 0;
}

const isBetter = (candidate: SlotFit, best: SlotFit) => candidate.pairs.length === best.pairs.length
  ? candidate.days > best.days : candidate.pairs.length > best.pairs.length;

/**
 * Place the overlapping captures, both lists newest first. Every range is seven
 * dates, so the best placement can always follow date order. It shows the most
 * captures, then the most shared dates; a tie keeps the newer capture.
 */
function fitOverlaps(weeks: RecapWeek[], captures: RecapHistoryEntry[]): SlotFit {
  const known = new Map<string, SlotFit>();
  const fit = (slot: number, index: number): SlotFit => {
    if (slot >= weeks.length || index >= captures.length) return { days: 0, pairs: [] };
    const key = `${slot}/${index}`;
    const saved = known.get(key);
    if (saved) return saved;
    const days = overlapDays(weeks[slot], captures[index]);
    const rest = days ? fit(slot + 1, index + 1) : null;
    // In order of preference on a tie: use both, leave the slot, leave the capture.
    const options: SlotFit[] = [
      ...(rest ? [{ days: rest.days + days, pairs: [[weeks[slot], captures[index]] as const, ...rest.pairs] }] : []),
      fit(slot + 1, index), fit(slot, index + 1),
    ];
    const best = options.reduce((chosen, option) => isBetter(option, chosen) ? option : chosen);
    known.set(key, best);
    return best;
  };
  return fit(0, 0);
}

/** At most one saved capture per completed week (newest first): exact ranges, then the best overlapping fit. */
export function assignCapturedWeeks(weeks: RecapWeek[], captures: RecapHistoryEntry[]): Map<RecapWeek, RecapHistoryEntry> {
  const exact = weeks.flatMap(week => {
    const capture = captures.find(({ weekStart, weekEnd }) => weekStart === week.from && weekEnd === week.to);
    return capture ? [[week, capture] as const] : [];
  });
  const used = new Set(exact.map(([, capture]) => capture));
  const filled = new Set(exact.map(([week]) => week));
  const remaining = captures.filter(capture => !used.has(capture))
    .sort((left, right) => right.weekEnd.localeCompare(left.weekEnd));
  return new Map([...exact, ...fitOverlaps(weeks.filter(week => !filled.has(week)), remaining).pairs]);
}
