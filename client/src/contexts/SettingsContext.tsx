import {
  createContext,
  useContext,
  useEffect,
  useState,
  ReactNode,
} from "react";
import { useDisplaySettings } from "@/hooks/use-settings";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import { useHouseholdCurrency } from "./HouseholdCurrencyContext";

interface SettingsContextType {
  theme: string;
  currency: string;
  timezone: string;
  numberFormat: string;
  dateFormat: string;
  firstDayOfWeek: string;
  viewMode: string;
  isLoading: boolean;
  sidebarCollapsed: boolean;
  animationsEnabled: boolean;
  toggleSidebar: () => void;
  toggleAnimations: () => void;
}

const SettingsContext = createContext<SettingsContextType | undefined>(
  undefined,
);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const { data: settings, isLoading } = useDisplaySettings();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [animationsEnabled, setAnimationsEnabled] = useState(() => {
    return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  // NEW-15: "today" and "this month" follow the saved time zone. Set during
  // render (idempotent) so consumers re-rendering with the new settings
  // already compute their ranges in it; an effect would run after them.
  setCalendarTimeZone(settings?.timezone);

  const toggleSidebar = () => setSidebarCollapsed((prev) => !prev);
  const toggleAnimations = () => setAnimationsEnabled((prev) => !prev);

  // Apply theme to document
  useEffect(() => {
    if (!settings) return;

    const root = document.documentElement;

    if (settings.theme === "dark") {
      root.classList.add("dark");
      root.classList.remove("light-gray");
    } else if (settings.theme === "light-gray") {
      root.classList.add("light-gray");
      root.classList.remove("dark");
    } else if (settings.theme === "light") {
      root.classList.remove("dark", "light-gray");
    } else {
      // System theme
      const prefersDark = window.matchMedia(
        "(prefers-color-scheme: dark)",
      ).matches;
      if (prefersDark) {
        root.classList.add("dark");
        root.classList.remove("light-gray");
      } else {
        root.classList.remove("dark", "light-gray");
      }
    }
  }, [settings?.theme]);

  const value: SettingsContextType = {
    theme: settings?.theme || "light-gray",
    currency: settings?.currency || "ZMW",
    timezone: settings?.timezone || "Africa/Lusaka",
    numberFormat: settings?.numberFormat || "US",
    dateFormat: settings?.dateFormat || "MM/DD/YYYY",
    firstDayOfWeek: settings?.firstDayOfWeek || "Sunday",
    viewMode: settings?.viewMode || "comfortable",
    isLoading,
    sidebarCollapsed,
    animationsEnabled,
    toggleSidebar,
    toggleAnimations,
  };

  return (
    <SettingsContext.Provider value={value}>
      {children}
    </SettingsContext.Provider>
  );
}

/**
 * In a household session `currency` is the household's, which the server works
 * every total out in: a member's own setting converts nothing, so using it
 * would only put the wrong currency on the amount.
 */
export function useSettings() {
  const context = useContext(SettingsContext);
  const householdCurrency = useHouseholdCurrency();
  if (context === undefined) {
    throw new Error("useSettings must be used within a SettingsProvider");
  }
  return householdCurrency === undefined ? context : { ...context, currency: householdCurrency };
}

// Import format utilities
import {
  formatCurrency as formatCurrencyUtil,
  formatDate as formatDateUtil,
  formatDateTime as formatDateTimeUtil,
  parseNumber as parseNumberUtil,
} from "@/lib/format";

// Re-export format utilities for convenience
export {
  formatCurrency,
  formatDate,
  formatDateTime,
  parseNumber,
} from "@/lib/format";

/**
 * Hook that provides formatting functions pre-configured with user settings
 */
export function useFormatters() {
  const settings = useSettings();

  return {
    /**
     * Preserve the amount's unit when supplied, using the viewer's number format.
     */
    formatCurrency: (amount: number | `${number}`, currency = settings.currency) => {
      return formatCurrencyUtil(
        amount,
        currency,
        settings.numberFormat,
      );
    },

    /**
     * Format a date using user's date format setting
     */
    formatDate: (date: Date | string) => {
      return formatDateUtil(date, settings.dateFormat);
    },

    /**
     * Format a date and time using user's date format setting
     */
    formatDateTime: (date: Date | string) => {
      return formatDateTimeUtil(date, settings.dateFormat);
    },

    /**
     * Parse a number string using user's number format setting
     */
    parseNumber: (value: string) => {
      return parseNumberUtil(value, settings.numberFormat);
    },

    // Raw settings for direct access
    currency: settings.currency,
    timezone: settings.timezone,
    numberFormat: settings.numberFormat,
    dateFormat: settings.dateFormat,
  };
}
