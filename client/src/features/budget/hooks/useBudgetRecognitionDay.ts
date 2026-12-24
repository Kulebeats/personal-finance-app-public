import { useCallback, useSyncExternalStore } from "react";
import { householdCalendarDate } from "@shared/household-calendar";
import { useHouseholdCalendarTimeZone } from "@/lib/calendarZone";

const MAX_WAIT = 26 * 60 * 60 * 1000;

function dayAt(time: number, zone: string) {
  return householdCalendarDate(new Date(time), zone);
}

// Search for the next civil day instead of adding a fixed number of hours.
function nextDayDelay(now: number, zone: string) {
  const day = dayAt(now, zone);
  let low = now;
  let high = now + MAX_WAIT;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (dayAt(middle, zone) === day) low = middle;
    else high = middle;
  }
  return high - now;
}

export function useBudgetRecognitionDay() {
  const zone = useHouseholdCalendarTimeZone();
  const getSnapshot = useCallback(() => dayAt(Date.now(), zone), [zone]);
  const subscribe = useCallback((notify: () => void) => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(refresh, nextDayDelay(Date.now(), zone));
    };
    const refresh = () => {
      clearTimeout(timer);
      schedule();
      notify();
    };
    const visible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    schedule();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [zone]);
  const day = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { day, recognitionDay: zone + ":" + day };
}
