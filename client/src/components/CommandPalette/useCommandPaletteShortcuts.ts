import * as React from "react";

interface CommandPaletteShortcutDeps {
  setLocation: (to: string) => void;
  setTheme: (theme: string) => void;
  theme: string | undefined;
  toggleSidebar: () => void;
}

/**
 * Global keyboard shortcuts for the command palette: `[` toggles the sidebar,
 * Alt+T toggles the theme, and "G then <key>" navigates. Ctrl/Cmd+K lives in
 * CommandPaletteProvider. Extracted unchanged from CommandPalette.tsx.
 */
export function useCommandPaletteShortcuts({
  setLocation,
  setTheme,
  theme,
  toggleSidebar,
}: CommandPaletteShortcutDeps): void {
  // Global Key Handler
  React.useEffect(() => {
    let lastKeyTime = 0;

    const down = (e: KeyboardEvent) => {
      // Ignore if typing in an input
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (
        e.defaultPrevented || e.isComposing || e.repeat || !target ||
        target.isContentEditable ||
        target.closest('input, textarea, select, [contenteditable="true"], [role="combobox"], [role="listbox"], [role="menu"], [role="dialog"]')
      ) {
        lastKeyString = "";
        return;
      }

      // Open Command Palette (Ctrl+K / Cmd+K): handled by CommandPaletteProvider.

      // Toggle Sidebar ( [ )
      if (e.key === "[" && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        toggleSidebar();
        return;
      }

      // Toggle Theme (Alt + T)
      if (e.key.toLowerCase() === "t" && e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setTheme(theme === "dark" ? "light" : "dark");
        return;
      }

      // "G then ..." Navigation Logic
      if (e.altKey || e.ctrlKey || e.metaKey) { lastKeyString = ""; return; }
      const currentTime = Date.now();
      const key = e.key.toLowerCase();

      if (lastKeyString === "g" && currentTime - lastKeyTime < 1000) {
        // Handle second key press within 1 second of 'g'
        const shortcuts: Record<string, string> = {
          a: "/accounts",
          b: "/budget",
          d: "/", // Dashboard
          g: "/goals",
          i: "/investments",
          c: "/recurring", // Calendar/Recurring
          r: "/reports",
          t: "/transactions",
          f: "/cash-flow",
        };

        if (shortcuts[key]) {
          e.preventDefault();
          setLocation(shortcuts[key]);
          lastKeyString = ""; // Reset
        }
      } else if (key === "g") {
        lastKeyString = "g";
        lastKeyTime = currentTime;
        return;
      }
    };

    // Mutable per-effect state read by the listener above (declared before
    // any keydown can fire; the listener is bound once per effect run).
    let lastKeyString = "";

    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [setLocation, setTheme, theme, toggleSidebar]);
}
