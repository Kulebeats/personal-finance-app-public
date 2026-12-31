import { arrayMove } from "@dnd-kit/sortable";
import type { IdentifiedWidgetPreference, ReportWidgetPreferences, ReportWidgetPreferencesPatch, WidgetPreference } from "@shared/reports";
import { CORE_WIDGETS, OPTIONAL_WIDGETS } from "./AnnualDashboardRegistry";
import { compareOptionalWidgetOrder, CORE_WIDGET_METADATA, OPTIONAL_WIDGET_METADATA } from "./widgetConstants";

type WidgetSection = "coreWidgets" | "optionalWidgets";
type WidgetMap = Record<string, WidgetPreference>;
type WidgetChanges = Record<string, Partial<WidgetPreference>>;
export type OptionalWidgetRow = IdentifiedWidgetPreference & { canReorder: boolean };

export function registeredWidgetMetadata(section: WidgetSection, id: string) {
  const registry = section === "coreWidgets" ? CORE_WIDGETS : OPTIONAL_WIDGETS;
  const metadata = section === "coreWidgets" ? CORE_WIDGET_METADATA : OPTIONAL_WIDGET_METADATA;
  return Object.hasOwn(registry, id) && Object.hasOwn(metadata, id) ? metadata[id] : undefined;
}

export function optionalWidgetRows(widgets: WidgetMap, draft: WidgetChanges = {}): OptionalWidgetRow[] {
  const fallbackEnabled = Object.keys(widgets).length === 0;
  return Object.values(OPTIONAL_WIDGET_METADATA)
    .filter(({ id }) => registeredWidgetMetadata("optionalWidgets", id))
    .map(({ id, defaultOrder }) => {
      const stored = Object.hasOwn(widgets, id) ? widgets[id] : undefined;
      const changes = draft[id];
      const canReorder = stored !== undefined || changes?.enabled === true;
      return {
        ...stored,
        id,
        enabled: changes?.enabled ?? stored?.enabled ?? fallbackEnabled,
        order: (canReorder ? changes?.order : undefined) ?? stored?.order ?? defaultOrder,
        canReorder,
      };
    })
    .sort((a, b) => Number(b.canReorder) - Number(a.canReorder) || compareOptionalWidgetOrder(a, b));
}

export function previewCoreWidgets(widgets: WidgetMap, draft: WidgetChanges = {}): WidgetMap {
  const enabled = Object.keys(widgets).length === 0;
  return Object.fromEntries(Object.values(CORE_WIDGET_METADATA)
    .filter(({ id }) => registeredWidgetMetadata("coreWidgets", id))
    .map(({ id, defaultOrder }) => {
      const baseline = Object.hasOwn(widgets, id) ? widgets[id] : { enabled, order: defaultOrder };
      return [id, { ...baseline, ...draft[id] }];
    }));
}

export function arrangeOptionalWidgetRows(rows: OptionalWidgetRow[], order: readonly string[]): OptionalWidgetRow[] {
  const eligible = new Map(rows.filter(({ canReorder }) => canReorder).map((row) => [row.id, row]));
  const ordered: OptionalWidgetRow[] = [];
  for (const id of order) {
    const row = eligible.get(id);
    if (row) {
      ordered.push(row);
      eligible.delete(id);
    }
  }
  // Rows first seen after the drag retain their slots in the latest layout.
  let index = 0;
  return rows.map((row) => row.canReorder && !eligible.has(row.id) ? ordered[index++] : row);
}

export function draggedWidgetOrder(
  rows: OptionalWidgetRow[],
  order: readonly string[],
  activeId: string | number,
  overId: string | number,
): string[] | null {
  const eligible = arrangeOptionalWidgetRows(rows, order).filter(({ canReorder }) => canReorder);
  const from = eligible.findIndex(({ id }) => id === activeId);
  const to = eligible.findIndex(({ id }) => id === overId);
  if (from === -1 || to === -1 || from === to) return null;
  // Capture the result, so a read that already reflects the drag cannot reverse it.
  return arrayMove(eligible, from, to).map(({ id }) => id);
}

export function optionalWidgetOrderChanges(
  rows: OptionalWidgetRow[],
  widgets: WidgetMap,
  order: readonly string[],
): WidgetChanges {
  const eligible = rows.filter(({ canReorder }) => canReorder);
  const reordered = arrangeOptionalWidgetRows(rows, order).filter(({ canReorder }) => canReorder);
  if (reordered.every(({ id }, index) => id === eligible[index].id)) return {};

  const movableIds = new Set(eligible.map(({ id }) => id));
  const reserved = new Set(Object.entries(widgets).filter(([id]) => !movableIds.has(id)).map(([, widget]) => widget.order));
  const maximumStartingSlot = Number.MAX_SAFE_INTEGER - reserved.size - eligible.length;
  const changes: WidgetChanges = {};
  let nextSlot = 0;
  for (const [index, row] of reordered.entries()) {
    const originalSlot = eligible[index].order;
    let slot = originalSlot <= maximumStartingSlot ? Math.max(originalSlot, nextSlot) : nextSlot;
    while (reserved.has(slot)) slot += 1;
    if (row.order !== slot) changes[row.id] = { order: slot };
    nextSlot = slot + 1;
  }
  return changes;
}

export function draftWidgetPreferences(
  preferences: ReportWidgetPreferences,
  draft: ReportWidgetPreferencesPatch,
  uncertain: ReportWidgetPreferencesPatch,
): ReportWidgetPreferencesPatch {
  const request: ReportWidgetPreferencesPatch = {};
  for (const section of ["coreWidgets", "optionalWidgets"] as const) {
    const widgets = preferences[section];
    const fallbackEnabled = Object.keys(widgets).length === 0;
    const changed: WidgetChanges = {};
    const ids = new Set([...Object.keys(draft[section] ?? {}), ...Object.keys(uncertain[section] ?? {})]);
    for (const id of ids) {
      const metadata = registeredWidgetMetadata(section, id);
      if (!metadata) continue;
      const fields = draft[section]?.[id] ?? {};
      const unconfirmed = uncertain[section]?.[id];
      if (Object.hasOwn(widgets, id)) {
        const stored = widgets[id];
        const desired = {
          ...(unconfirmed?.enabled !== undefined ? { enabled: stored.enabled } : {}),
          ...(unconfirmed?.order !== undefined ? { order: stored.order } : {}),
          ...fields,
        };
        const differences = Object.fromEntries(Object.entries(desired).filter(([field, value]) => {
          const key = field as keyof WidgetPreference;
          return unconfirmed?.[key] !== undefined || value !== stored[key];
        }));
        if (Object.keys(differences).length) changed[id] = differences;
      } else if (fields.enabled !== undefined) {
        // A drag alone cannot create a setting. Retain an explicitly enabled draft's order.
        const order = fields.enabled ? fields.order ?? metadata.defaultOrder : metadata.defaultOrder;
        if (unconfirmed?.enabled !== undefined || fields.enabled !== fallbackEnabled || order !== metadata.defaultOrder) {
          changed[id] = { enabled: fields.enabled, order, chartType: section === "coreWidgets" ? "active" : "default" };
        }
      }
    }
    if (Object.keys(changed).length) request[section] = changed;
  }
  return request;
}

export function rememberUnconfirmedWidgetChanges(
  previous: ReportWidgetPreferencesPatch,
  draft: ReportWidgetPreferencesPatch,
  request: ReportWidgetPreferencesPatch,
): ReportWidgetPreferencesPatch {
  const result = { ...previous };
  for (const section of ["coreWidgets", "optionalWidgets"] as const) {
    const unconfirmed = { ...result[section] };
    for (const [id, submitted] of Object.entries(request[section] ?? {})) {
      const edited = draft[section]?.[id];
      const fields = { ...unconfirmed[id] };
      if (edited?.enabled !== undefined && submitted.enabled !== undefined) fields.enabled = submitted.enabled;
      if (edited?.order !== undefined && submitted.order !== undefined) fields.order = submitted.order;
      if (Object.keys(fields).length) unconfirmed[id] = fields;
    }
    if (Object.keys(unconfirmed).length) result[section] = unconfirmed;
  }
  return result;
}
