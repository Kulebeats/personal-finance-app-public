import { subDays, startOfMonth, endOfMonth, subMonths, startOfYear, endOfYear, subYears } from "date-fns";
import { calendarTodayAsLocalDate } from "@/lib/calendarZone";
import type { DateRange } from "./DateRangePopover";

/**
 * Date range presets - Extracted from DateRangePopover (Rule 2 LOC)
 */
type PresetKey = "last7" | "last14" | "last30" | "thisMonth" | "lastMonth" | "thisYear" | "lastYear";

export interface Preset {
  key: PresetKey;
  label: string;
  getRange: () => DateRange;
}

// NEW-15: presets count from today in the calendar zone.
const lastDays = (days: number): DateRange => ({ startDate: subDays(calendarTodayAsLocalDate(), days), endDate: calendarTodayAsLocalDate() });

export const presets: Preset[] = [
  {
    key: "last7",
    label: "Last 7 days",
    getRange: () => lastDays(7),
  },
  {
    key: "last14",
    label: "Last 14 days",
    getRange: () => lastDays(14),
  },
  {
    key: "last30",
    label: "Last 30 days",
    getRange: () => lastDays(30),
  },
  {
    key: "thisMonth",
    label: "This month",
    getRange: () => ({
      startDate: startOfMonth(calendarTodayAsLocalDate()),
      endDate: endOfMonth(calendarTodayAsLocalDate()),
    }),
  },
  {
    key: "lastMonth",
    label: "Last month",
    getRange: () => {
      const lastMonth = subMonths(calendarTodayAsLocalDate(), 1);
      return {
        startDate: startOfMonth(lastMonth),
        endDate: endOfMonth(lastMonth),
      };
    },
  },
  {
    key: "thisYear",
    label: "This year",
    getRange: () => ({
      startDate: startOfYear(calendarTodayAsLocalDate()),
      endDate: endOfYear(calendarTodayAsLocalDate()),
    }),
  },
  {
    key: "lastYear",
    label: "Last year",
    getRange: () => {
      const lastYear = subYears(calendarTodayAsLocalDate(), 1);
      return {
        startDate: startOfYear(lastYear),
        endDate: endOfYear(lastYear),
      };
    },
  },
];
