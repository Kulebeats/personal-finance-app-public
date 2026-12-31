import React, { useState, useEffect, useRef } from "react";
import { reportPreferenceActionError } from "@/hooks/use-report-preference-action";
import { HouseholdActionOfflineError } from "@/hooks/household-action-online";
import { assertOperationLifetime, captureOperationLifetime } from "@/lib/operation-lifetime";
import type { HttpError } from "@/lib/queryClient";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import {
  ReportWidgetPreferences,
  ReportWidgetPreferencesPatch,
  CustomChartConfig,
  WidgetPreference,
} from "@shared/reports";
import {
  arrangeOptionalWidgetRows,
  draggedWidgetOrder,
  draftWidgetPreferences,
  optionalWidgetOrderChanges,
  optionalWidgetRows,
  previewCoreWidgets,
  registeredWidgetMetadata,
  rememberUnconfirmedWidgetChanges,
} from "./dashboardWidgetPreferences";
import { CustomizeDashboardOptionalTab } from "./CustomizeDashboardOptionalTab";
import { CustomizeDashboardCoreTab } from "./CustomizeDashboardCoreTab";
import { CustomizeDashboardCustomTab } from "./CustomizeDashboardCustomTab";
import { CustomizeDashboardFooter } from "./CustomizeDashboardFooter";

interface CustomizeDashboardModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preferences: ReportWidgetPreferences;
  onSave: (prefs: ReportWidgetPreferencesPatch) => Promise<ReportWidgetPreferences>;
  onReset: () => Promise<ReportWidgetPreferences>;
  customCharts: CustomChartConfig[];
  onEditCustomChart: (chart: CustomChartConfig) => void;
  onDeleteCustomChart: (id: string) => Promise<unknown>;
}

export function CustomizeDashboardModal({
  open,
  onOpenChange,
  preferences,
  onSave,
  onReset,
  customCharts,
  onEditCustomChart,
  onDeleteCustomChart,
}: CustomizeDashboardModalProps) {
  const [basePrefs, setBasePrefs] =
    useState<ReportWidgetPreferences>(preferences);
  const [draft, setDraft] = useState<{ fields: ReportWidgetPreferencesPatch; order: string[] }>({
    fields: {}, order: [],
  });
  const draftRef = useRef(draft);
  const unconfirmed = useRef<ReportWidgetPreferencesPatch>({});
  const updateDraft = (next: typeof draft) => {
    draftRef.current = next;
    setDraft(next);
  };
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [failedReset, setFailedReset] = useState(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const operation = useRef(captureOperationLifetime());

  useEffect(() => {
    setBasePrefs(preferences);
  }, [preferences]);

  useEffect(() => {
    generation.current += 1;
    const empty = { fields: {}, order: [] };
    draftRef.current = empty;
    setDraft(empty);
    unconfirmed.current = {};
    setSaveError(null);
    pending.current = false;
    setSaving(false);
    setResetting(false);
    setFailedReset(false);
    return () => { generation.current += 1; };
  }, [open]);

  const orderedOptional = arrangeOptionalWidgetRows(
    optionalWidgetRows(basePrefs.optionalWidgets, draft.fields.optionalWidgets), draft.order,
  );
  const localPrefs = {
    ...basePrefs,
    coreWidgets: previewCoreWidgets(basePrefs.coreWidgets, draft.fields.coreWidgets),
  };

  const toggleWidget = (section: "coreWidgets" | "optionalWidgets", id: string, enabled: boolean) => {
    if (resetting || !registeredWidgetMetadata(section, id)) return;
    const { fields, order } = draftRef.current;
    const removingDraftOnly = section === "optionalWidgets" && !enabled && !Object.hasOwn(basePrefs.optionalWidgets, id);
    updateDraft({
      fields: { ...fields, [section]: { ...fields[section], [id]: { enabled } } },
      order: removingDraftOnly ? order.filter((widgetId) => widgetId !== id) : order,
    });
  };

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || resetting || active.id === over.id) return;
    const { fields, order } = draftRef.current;
    const rows = optionalWidgetRows(basePrefs.optionalWidgets, fields.optionalWidgets);
    const reordered = draggedWidgetOrder(rows, order, active.id, over.id);
    if (reordered) updateDraft({ fields, order: reordered });
  };

  const handleSave = async () => {
    if (pending.current) return;
    try { assertOperationLifetime(operation.current); } catch { return; }
    const submitted = draftRef.current;
    const optional = { ...submitted.fields.optionalWidgets };
    const rows = optionalWidgetRows(basePrefs.optionalWidgets, optional);
    for (const [id, fields] of Object.entries(optionalWidgetOrderChanges(rows, basePrefs.optionalWidgets, submitted.order))) {
      optional[id] = { ...optional[id], ...fields };
    }
    const edits = { ...submitted.fields, optionalWidgets: optional };
    const request = draftWidgetPreferences(basePrefs, edits, unconfirmed.current);
    if (!Object.keys(request).length) { onOpenChange(false); return; }
    const started = generation.current;
    pending.current = true;
    setSaving(true);
    setSaveError(null);
    setFailedReset(false);
    try {
      assertOperationLifetime(operation.current);
      const acknowledged = await onSave(request);
      if (started !== generation.current) return;
      assertOperationLifetime(operation.current);
      const remaining: ReportWidgetPreferencesPatch = {};
      for (const section of ["coreWidgets", "optionalWidgets"] as const) {
        for (const [id, fields] of Object.entries(draftRef.current.fields[section] ?? {})) {
          const unsaved = Object.fromEntries(Object.entries(fields).filter(([field, value]) =>
            value !== submitted.fields[section]?.[id]?.[field as keyof WidgetPreference]));
          if (Object.keys(unsaved).length) {
            remaining[section] ??= {};
            remaining[section]![id] = unsaved;
          }
        }
      }
      const latestOrder = draftRef.current.order;
      const sameOrder = latestOrder.length === submitted.order.length &&
        latestOrder.every((id, index) => id === submitted.order[index]);
      const remainingOrder = sameOrder ? [] : latestOrder;
      setBasePrefs(acknowledged);
      unconfirmed.current = {};
      updateDraft({ fields: remaining, order: remainingOrder });
      if (!Object.keys(remaining).length && !remainingOrder.length) onOpenChange(false);
    } catch (error) {
      if (started !== generation.current) return;
      try { assertOperationLifetime(operation.current); } catch { return; }
      const status = error instanceof Error ? (error as HttpError).status : undefined;
      if (!(error instanceof HouseholdActionOfflineError) && (status === undefined || status === 408 || status >= 500)) {
        unconfirmed.current = rememberUnconfirmedWidgetChanges(unconfirmed.current, edits, request);
      }
      setSaveError(reportPreferenceActionError(error, "save"));
    } finally {
      try { assertOperationLifetime(operation.current); } catch { return; }
      if (started === generation.current) { pending.current = false; setSaving(false); }
    }
  };

  const handleReset = async () => {
    if (pending.current) return;
    const started = generation.current;
    try { assertOperationLifetime(operation.current); } catch { return; }
    pending.current = true;
    setSaving(true); setResetting(true); setSaveError(null);
    try {
      await onReset();
      if (started !== generation.current) return;
      assertOperationLifetime(operation.current);
      onOpenChange(false);
    } catch (error) {
      if (started !== generation.current) return;
      try { assertOperationLifetime(operation.current); } catch { return; }
      setFailedReset(true);
      setSaveError(reportPreferenceActionError(error, "reset"));
    } finally {
      try { assertOperationLifetime(operation.current); } catch { return; }
      if (started === generation.current) { pending.current = false; setSaving(false); setResetting(false); }
    }
  };

  return (
    <Dialog open={open} onOpenChange={next => { if (!resetting) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-[700px] h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Customize Dashboard</DialogTitle>
          <DialogDescription>
            Manage visibility and order of your dashboard widgets. Reset restores the default layout. Custom charts are retained.
          </DialogDescription>
        </DialogHeader>

        <fieldset disabled={resetting} className="flex-1 overflow-hidden">
          <Tabs defaultValue="optional" className="h-full flex flex-col">
            <TabsList className="mb-4">
              <TabsTrigger value="optional">Analysis Widgets</TabsTrigger>
              <TabsTrigger value="core">Core Widgets</TabsTrigger>
              <TabsTrigger value="custom">Custom Charts</TabsTrigger>
            </TabsList>

            <TabsContent
              value="optional"
              className="flex-1 flex flex-col overflow-hidden min-h-0"
            >
              <CustomizeDashboardOptionalTab
                orderedOptional={orderedOptional}
                toggleOptional={(id, enabled) => toggleWidget("optionalWidgets", id, enabled)}
                handleDragEnd={handleDragEnd}
                sensors={sensors}
              />
            </TabsContent>

            <TabsContent value="core" className="flex-1 overflow-hidden">
              <CustomizeDashboardCoreTab
                localPrefs={localPrefs}
                toggleCore={(id, enabled) => toggleWidget("coreWidgets", id, enabled)}
              />
            </TabsContent>

            <TabsContent value="custom" className="flex-1 overflow-hidden">
              <CustomizeDashboardCustomTab
                customCharts={customCharts}
                onEditCustomChart={onEditCustomChart}
                onDeleteCustomChart={onDeleteCustomChart}
                onClose={() => onOpenChange(false)}
              />
            </TabsContent>
          </Tabs>
        </fieldset>
        <CustomizeDashboardFooter
          saving={saving}
          resetting={resetting}
          failedReset={failedReset}
          error={saveError}
          onSave={handleSave}
          onReset={handleReset}
          onCancel={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
