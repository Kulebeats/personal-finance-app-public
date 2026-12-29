import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import {
  useDisplaySettings,
  useUpdateDisplaySettings,
} from "@/hooks/use-settings";
import { WidgetConfig } from "@/components/dashboard/CustomizeDashboardModal";
import { arrayMove } from "@dnd-kit/sortable";
import { toast } from "sonner";
import { assertOperationLifetime, captureOperationLifetime } from "@/lib/operation-lifetime";
import { userErrorMessage } from "@/lib/errorCopy";
import type { HttpError } from "@/lib/queryClient";
import { HouseholdActionOfflineError, isHouseholdActionOnline, subscribeHouseholdConnectivity } from "./household-action-online";

const OFFLINE_SAVE = "Reconnect, then choose Retry Save to save your dashboard changes.";
const UNCONFIRMED_SAVE = "We couldn’t confirm your dashboard changes. Choose Retry Save to try again.";
const sameLayout = (a: WidgetConfig[], b: WidgetConfig[]) => JSON.stringify(a) === JSON.stringify(b);

function clearDebounce(queue: { timer: ReturnType<typeof setTimeout> | null }) {
  if (queue.timer !== null) clearTimeout(queue.timer);
  queue.timer = null;
}

const DEFAULT_WIDGETS: WidgetConfig[] = [
  { id: "weekly-recap", label: "Weekly Recap", enabled: true },
  { id: "budget-summary", label: "Budget Summary", enabled: true },
  { id: "transactions-list", label: "Transactions List", enabled: true },
  { id: "spending-trend", label: "Spending Trend", enabled: true },
  { id: "top-merchants", label: "Top Merchants", enabled: true },
  { id: "net-worth", label: "Net Worth", enabled: true },
  { id: "annual-summary", label: "Annual Summary", enabled: true },
  { id: "recent-transactions", label: "Recent Transactions", enabled: true },
  { id: "cash-flow", label: "Cash Flow", enabled: true },
  { id: "recurring", label: "Recurring Expenses", enabled: true },
  { id: "spending-category", label: "Spending by Category", enabled: true },
  { id: "accounts", label: "Accounts", enabled: true },
  { id: "goals", label: "Goals", enabled: true },
  { id: "budget-status", label: "Budget Status", enabled: true },
  { id: "investments", label: "Investment Portfolio", enabled: true },
];

const DEFAULT_WIDGETS_BY_ID = new Map(
  DEFAULT_WIDGETS.map((widget) => [widget.id, widget]),
);

function isWidgetConfig(value: unknown): value is WidgetConfig {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WidgetConfig>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.enabled === "boolean" &&
    (candidate.label === undefined || typeof candidate.label === "string")
  );
}

function sanitizeWidgets(rawWidgets: unknown): WidgetConfig[] | null {
  if (!Array.isArray(rawWidgets)) return null;

  const sanitized: WidgetConfig[] = [];
  const seen = new Set<string>();

  for (const rawWidget of rawWidgets) {
    if (!isWidgetConfig(rawWidget)) continue;
    if (seen.has(rawWidget.id)) continue;

    const defaultWidget = DEFAULT_WIDGETS_BY_ID.get(rawWidget.id);
    const label = rawWidget.label ?? defaultWidget?.label ?? rawWidget.id;

    sanitized.push({
      id: rawWidget.id,
      label,
      enabled: rawWidget.enabled,
    });
    seen.add(rawWidget.id);
  }

  return sanitized.length > 0 ? sanitized : null;
}

function widgetsFromSettings(rawWidgets: unknown): WidgetConfig[] {
  const savedWidgets = sanitizeWidgets(rawWidgets);
  if (!savedWidgets) return DEFAULT_WIDGETS;

  const savedIds = new Set(savedWidgets.map(widget => widget.id));
  return [...savedWidgets, ...DEFAULT_WIDGETS.filter(widget => !savedIds.has(widget.id))];
}

export function useDashboardWidgets() {
  const { data: settings, isLoading, isFetching, fetchStatus, error: settingsError, refetch } = useDisplaySettings();
  const waitingForRead = isLoading || isFetching || fetchStatus === "paused";
  const layoutMayHaveSent = useRef<boolean | undefined>(undefined);
  const { mutateAsync: updateSettings } = useUpdateDisplaySettings(mayHaveSent => {
    layoutMayHaveSent.current = mayHaveSent;
  });
  const [widgets, setWidgets] = useState<WidgetConfig[]>(DEFAULT_WIDGETS);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [saveStatus, setSaveStatus] = useState<"idle" | "unsaved" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSavePending, setIsSavePending] = useState(false);
  const [online, setOnline] = useState(isHouseholdActionOnline);
  const save = useRef(updateSettings);
  save.current = updateSettings;
  const operation = useRef(captureOperationLifetime());
  const operationIsCurrent = operation.current === captureOperationLifetime() && operation.current?.active !== false;
  const subject = operation.current?.expectations?.subject;
  const wrongSubject = !!(settings && subject && settings.userId !== subject);
  const canUseSettings = operationIsCurrent && !!settings && !wrongSubject;
  const rawWidgets = canUseSettings ? settings?.dashboardWidgets?.widgets : undefined;
  const storedWidgets = useMemo(() => widgetsFromSettings(rawWidgets), [rawWidgets]);
  const hasEditableLayout = operationIsCurrent && hasLoaded;
  const readError = settingsError ? userErrorMessage(settingsError, "Refresh to verify your dashboard layout.")
    : wrongSubject ? "Refresh to verify your dashboard layout." : null;
  const queue = useRef({
    active: true,
    pending: null as WidgetConfig[] | null,
    failed: false,
    uncertain: false,
    draft: DEFAULT_WIDGETS,
    acknowledged: DEFAULT_WIDGETS,
    timer: null as ReturnType<typeof setTimeout> | null,
  });
  const requireRetry = useCallback((message: string, uncertain = false) => {
    const current = queue.current;
    clearDebounce(current);
    current.uncertain ||= uncertain;
    if (!current.pending && !current.uncertain && sameLayout(current.draft, current.acknowledged)) {
      current.failed = false;
      setSaveError(null);
      setSaveStatus("idle");
      return;
    }
    current.failed = true;
    setSaveError(message);
    setSaveStatus("error");
  }, []);

  const saveLatest = useCallback(async function persistLatest(force = false): Promise<void> {
    const current = queue.current;
    if (!current.active || current.pending || (current.failed && !force)) return;
    try { assertOperationLifetime(operation.current); } catch { return; }
    if (operation.current !== captureOperationLifetime()) return;
    clearDebounce(current);
    if (!force && sameLayout(current.draft, current.acknowledged)) return;
    if (!isHouseholdActionOnline()) {
      requireRetry(OFFLINE_SAVE);
      return;
    }

    const sent = current.draft;
    current.pending = sent;
    current.failed = false;
    layoutMayHaveSent.current = undefined;
    setIsSavePending(true);
    setSaveError(null);
    setSaveStatus("saving");
    try {
      const acknowledged = await save.current({ dashboardWidgets: { widgets: sent, version: 1 } });
      if (!current.active || operation.current !== captureOperationLifetime()) return;
      assertOperationLifetime(operation.current);
      const stored = acknowledged?.dashboardWidgets;
      if (!stored || stored.version !== 1 || !Array.isArray(stored.widgets) || stored.widgets.length !== sent.length ||
        !stored.widgets.every((widget, index) => isWidgetConfig(widget) && widget.id === sent[index].id && widget.label === sent[index].label && widget.enabled === sent[index].enabled)) {
        throw new Error("Dashboard layout was not acknowledged. Retry saving.");
      }
      current.acknowledged = sent;
      current.pending = null;
      current.uncertain = false;
      setIsSavePending(false);
      if (sameLayout(current.draft, sent)) {
        current.failed = false;
        setSaveError(null);
        setSaveStatus("saved");
        toast.success("Dashboard layout saved");
      } else if (!current.failed) {
        setSaveStatus("unsaved");
        // A newer draft whose debounce already expired follows this acknowledgement.
        if (!current.timer) void persistLatest();
      }
    } catch (error) {
      if (!current.active) return;
      try { assertOperationLifetime(operation.current); } catch { return; }
      if (operation.current !== captureOperationLifetime()) return;
      current.pending = null;
      setIsSavePending(false);
      const status = (error as HttpError | undefined)?.status;
      if (error instanceof HouseholdActionOfflineError) {
        requireRetry(OFFLINE_SAVE, layoutMayHaveSent.current === true);
      } else {
        const message = typeof status === "number" && status >= 400 && status < 500
          ? userErrorMessage(error, UNCONFIRMED_SAVE) : UNCONFIRMED_SAVE;
        requireRetry(message, layoutMayHaveSent.current !== false);
      }
    }
  }, [requireRetry]);

  // SessionBoundary keys this hook's tree by lifetime; discard its timer and response on unmount.
  useLayoutEffect(() => {
    const current = queue.current;
    current.active = true;
    const unsubscribe = subscribeHouseholdConnectivity(connected => {
      setOnline(connected);
      if (!connected && current.active && !current.failed && operation.current === captureOperationLifetime() &&
        !sameLayout(current.draft, current.pending ?? current.acknowledged)) requireRetry(OFFLINE_SAVE);
    });
    setOnline(isHouseholdActionOnline());
    return () => {
      current.active = false;
      clearDebounce(current);
      unsubscribe();
    };
  }, [requireRetry]);

  useEffect(() => {
    // Cached widgets can render during reconciliation. Editing starts after the read succeeds.
    if (hasLoaded || waitingForRead || settingsError || !canUseSettings) return;
    queue.current.acknowledged = storedWidgets;
    queue.current.draft = storedWidgets;
    setWidgets(storedWidgets);
    setHasLoaded(true);
  }, [canUseSettings, storedWidgets, hasLoaded, waitingForRead, settingsError]);

  const changeDraft = (next: WidgetConfig[]) => {
    const current = queue.current;
    if (!hasEditableLayout || !current.active || operation.current !== captureOperationLifetime() ||
      operation.current?.active === false || sameLayout(next, current.draft)) return;
    current.draft = next;
    setWidgets(next);
    clearDebounce(current);
    if (!current.pending && !current.uncertain && sameLayout(next, current.acknowledged)) {
      current.failed = false;
      setSaveError(null);
      setSaveStatus(status => status === "saved" ? status : "idle");
      return;
    }
    if (current.failed) return; // Explicit Retry resumes after a failure, without a retry loop.
    if (!isHouseholdActionOnline()) {
      requireRetry(OFFLINE_SAVE);
      return;
    }
    setSaveStatus(current.pending ? "saving" : "unsaved");
    current.timer = setTimeout(() => { current.timer = null; void saveLatest(); }, 1000);
  };

  const toggleWidget = (id: string) => {
    changeDraft(queue.current.draft.map(w => w.id === id ? { ...w, enabled: !w.enabled } : w));
  };

  const reorderWidgets = (activeId: string, overId: string) => {
    const items = queue.current.draft;
    const oldIndex = items.findIndex(item => item.id === activeId);
    const newIndex = items.findIndex(item => item.id === overId);
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    changeDraft(arrayMove(items, oldIndex, newIndex));
  };

  const resetToDefault = () => changeDraft(DEFAULT_WIDGETS);

  return {
    widgets: hasEditableLayout ? widgets : storedWidgets,
    toggleWidget,
    reorderWidgets,
    resetToDefault,
    saveStatus,
    saveError,
    isDirty: saveStatus === "unsaved" || saveStatus === "saving" || saveStatus === "error",
    retrySaveDisabled: isSavePending || !online,
    waitingToRetrySave: saveStatus === "error" && isSavePending,
    retrySave: () => { if (queue.current.failed) void saveLatest(true); },
    loadError: hasEditableLayout ? null : readError,
    retryLoad: () => {
      try { assertOperationLifetime(operation.current); } catch { return; }
      void refetch();
    },
    isLoading: !hasEditableLayout && (waitingForRead || readError === null),
  };
}
