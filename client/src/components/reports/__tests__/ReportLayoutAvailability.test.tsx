/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DragEndEvent } from "@dnd-kit/core";
import { useState, type ComponentProps, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportWidgetPreferences, ReportWidgetPreferencesPatch } from "@shared/reports";
import { serverResetDefaultsFixture } from "@/hooks/__tests__/report-widget-defaults.fixture";
import {
  useReportWidgetPreferences,
  useResetReportWidgetPreferences,
  useUpdateReportWidgetPreferences,
} from "@/hooks/use-report-widget-preferences";
import { CustomizeDashboardModal } from "../CustomizeDashboardModal";
import { WidgetGalleryModal } from "../WidgetGalleryModal";
import { OPTIONAL_WIDGET_METADATA } from "../widgetConstants";

const mocks = vi.hoisted(() => ({
  read: vi.fn<(url: string) => Promise<Response>>(),
  api: vi.fn<(path: string, options: RequestInit) => Promise<unknown>>(),
}));
vi.mock("@/lib/api", () => ({ apiCall: mocks.api }));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: mocks.read }));

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/core")>();
  const drops = [
    ["cumulativeGrowth", "monthlyTrends", "Drop Cumulative Growth on Monthly Trends"],
    ["monthlyTrends", "cumulativeGrowth", "Drop Monthly Trends on Cumulative Growth"],
    ["futureOptionalWidget", "monthlyTrends", "Drop unknown widget on Monthly Trends"],
    ["categoryBreakdown", "monthlyTrends", "Drop Category Breakdown on Monthly Trends"],
  ] as const;
  return {
    ...actual,
    // Deliver deterministic drag results without relying on jsdom geometry.
    DndContext: ({ children, onDragEnd, ...props }: ComponentProps<typeof actual.DndContext>) => (
      <>
        <actual.DndContext {...props} onDragEnd={onDragEnd}>{children}</actual.DndContext>
        {drops.map(([id, overId, label]) => (
          <button key={label} type="button" onClick={() => onDragEnd?.({
            active: { id }, over: { id: overId },
          } as unknown as DragEndEvent)}>
            {label}
          </button>
        ))}
      </>
    ),
  };
});

const PREFS_KEY = ["settings", "report-widgets"];
const GROWTH_CHECKBOX = "Enable Cumulative Growth";
const GROWTH_SWITCH = "Show Cumulative Growth";
const growthFirstWrite = { enabled: true, order: OPTIONAL_WIDGET_METADATA.cumulativeGrowth.defaultOrder, chartType: "default" };
const olderPartial: ReportWidgetPreferences = {
  ...serverResetDefaultsFixture,
  coreWidgets: {
    ...serverResetDefaultsFixture.coreWidgets,
    futureCoreWidget: { enabled: true, order: 99, chartType: "future" },
  },
  optionalWidgets: {
    monthlyTrends: { enabled: true, order: 0, chartType: "line", expanded: true },
    forecast: { enabled: true, order: 1, chartType: "area" },
    categoryBreakdown: { enabled: false, order: 2, chartType: "bar" },
    netWorthTimeline: { ...serverResetDefaultsFixture.optionalWidgets.netWorthTimeline, order: 7 },
    futureOptionalWidget: { enabled: true, order: 99, chartType: "future" },
  },
  hasCompletedWidgetSetup: true,
};

const reply = (preferences: ReportWidgetPreferences) => ({ success: true, data: { preferences } });
const patch = (body: ReportWidgetPreferencesPatch) => ({ path: "/settings/report-widgets", method: "PATCH", body });

function writes() {
  return mocks.api.mock.calls.map(([path, options]) => ({
    path, method: options.method, body: JSON.parse(String(options.body)),
  }));
}

function CustomizeDriver() {
  const { data: preferences } = useReportWidgetPreferences();
  const { mutateAsync: update } = useUpdateReportWidgetPreferences();
  const { mutateAsync: reset } = useResetReportWidgetPreferences();
  const [open, setOpen] = useState(false);
  if (!preferences) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open layout editor</button>
      <CustomizeDashboardModal open={open} onOpenChange={setOpen} preferences={preferences}
        onSave={update} onReset={reset} customCharts={preferences.customCharts}
        onEditCustomChart={() => undefined} onDeleteCustomChart={async () => undefined} />
    </>
  );
}

const clients: QueryClient[] = [];
function mount(view: ReactNode, preferences: ReportWidgetPreferences) {
  mocks.read.mockImplementation(async url => {
    if (url !== "/api/settings/report-widgets") throw new Error("Unexpected report layout read");
    return Response.json(reply(preferences));
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(client);
  render(<QueryClientProvider client={client}>{view}</QueryClientProvider>);
  return client;
}

let wasOnline: boolean;
beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  mocks.read.mockReset();
  mocks.api.mockReset();
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach(client => client.clear());
  onlineManager.setOnline(wasOnline);
});

async function openEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Open layout editor" }));
  return within(await screen.findByRole("dialog", { name: "Customize Dashboard" }));
}

async function saveEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
}

describe("Report layout availability", () => {
  it("enables an absent widget from the server default layout, then saves only enabled for that widget", async () => {
    const initial = serverResetDefaultsFixture;
    const enabled = { ...initial, optionalWidgets: { ...initial.optionalWidgets, cumulativeGrowth: growthFirstWrite } };
    const disabled = {
      ...enabled, optionalWidgets: { ...enabled.optionalWidgets, cumulativeGrowth: { ...growthFirstWrite, enabled: false } },
    };
    const client = mount(<CustomizeDriver />, initial);
    const user = userEvent.setup();
    const editor = await openEditor(user);
    expect(client.getQueryData(PREFS_KEY)).toEqual(initial);
    expect(editor.getByRole("checkbox", { name: "Enable Monthly Trends" })).toBeChecked();
    const growth = editor.getByRole("checkbox", { name: GROWTH_CHECKBOX });
    expect(growth).not.toBeChecked();
    expect(mocks.api).not.toHaveBeenCalled();

    mocks.api.mockResolvedValueOnce(reply(enabled));
    await user.click(growth);
    expect(growth).toBeChecked();
    expect(mocks.api).not.toHaveBeenCalled();
    await saveEditor(user);
    expect(writes()).toEqual([patch({ optionalWidgets: { cumulativeGrowth: growthFirstWrite } })]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(enabled);

    const reopened = await openEditor(user);
    expect(reopened.getByRole("checkbox", { name: GROWTH_CHECKBOX })).toBeChecked();
    mocks.api.mockResolvedValueOnce(reply(disabled));
    await user.click(reopened.getByRole("checkbox", { name: GROWTH_CHECKBOX }));
    await saveEditor(user);
    expect(writes()).toEqual([
      patch({ optionalWidgets: { cumulativeGrowth: growthFirstWrite } }),
      patch({ optionalWidgets: { cumulativeGrowth: { enabled: false } } }),
    ]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(disabled);
  });

  it("retries an explicit hide after the first enable may have committed without an acknowledgement", async () => {
    const initial = serverResetDefaultsFixture;
    const client = mount(<CustomizeDriver />, initial);
    const user = userEvent.setup();
    const editor = await openEditor(user);
    const growth = editor.getByRole("checkbox", { name: GROWTH_CHECKBOX });
    expect(growth).not.toBeChecked();
    expect(initial.optionalWidgets).not.toHaveProperty("cumulativeGrowth");

    let loseResponse!: () => void;
    const firstResponse = new Promise<never>((_resolve, reject) => {
      loseResponse = () => reject(new TypeError("Connection closed after sending the layout"));
    });

    let stored = initial;
    mocks.api.mockImplementationOnce(() => {
      // Model a committed enable without changing the client's confirmed layout.
      stored = { ...initial, optionalWidgets: { ...initial.optionalWidgets, cumulativeGrowth: growthFirstWrite } };
      return firstResponse;
    }).mockImplementationOnce(async (_path, { body }) => {
      const submitted = JSON.parse(String(body)) as ReportWidgetPreferencesPatch;
      const cumulativeGrowth = { ...stored.optionalWidgets.cumulativeGrowth, ...submitted.optionalWidgets?.cumulativeGrowth };
      stored = { ...stored, optionalWidgets: { ...stored.optionalWidgets, cumulativeGrowth } };
      return reply(stored);
    });

    await user.click(growth);
    expect(growth).toBeChecked();
    await user.click(editor.getByRole("button", { name: "Save Changes" }));
    expect(await editor.findByRole("button", { name: "Saving…" })).toBeDisabled();
    await waitFor(() => expect(writes()).toEqual([patch({ optionalWidgets: { cumulativeGrowth: growthFirstWrite } })]));
    expect(stored.optionalWidgets.cumulativeGrowth.enabled).toBe(true);

    await user.click(growth);
    expect(growth).not.toBeChecked();
    await act(async () => { loseResponse(); });
    const retry = await editor.findByRole("button", { name: "Retry Save" });
    expect(editor.getByRole("alert")).toHaveTextContent("We couldn't confirm the dashboard save.");
    expect(growth).not.toBeChecked();
    expect(stored.optionalWidgets.cumulativeGrowth.enabled).toBe(true);
    expect(client.getQueryData(PREFS_KEY)).toEqual(initial);
    expect(writes()).toHaveLength(1);

    await user.click(retry);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual(patch({ optionalWidgets: { cumulativeGrowth: { ...growthFirstWrite, enabled: false } } }));
    expect(stored.optionalWidgets.cumulativeGrowth).toEqual({ ...growthFirstWrite, enabled: false });
    expect(client.getQueryData(PREFS_KEY)).toEqual(stored);
    const reopened = await openEditor(user);
    expect(reopened.getByRole("checkbox", { name: GROWTH_CHECKBOX })).not.toBeChecked();
  });

  it.each([
    { move: false, description: "without moving it" },
    { move: true, description: "after moving it above Monthly Trends" },
  ])("discards an unsubmitted enable $description", async ({ move }) => {
    const initial = serverResetDefaultsFixture;
    const client = mount(<CustomizeDriver />, initial);
    const user = userEvent.setup();
    const editor = await openEditor(user);
    const monthlyTrends = editor.getByRole("checkbox", { name: "Enable Monthly Trends" });
    const growth = editor.getByRole("checkbox", { name: GROWTH_CHECKBOX });
    expect(editor.getAllByRole("checkbox")[0]).toBe(monthlyTrends);
    expect(growth).not.toBeChecked();

    await user.click(growth);
    expect(growth).toBeChecked();
    if (move) {
      await user.click(editor.getByRole("button", { name: "Drop Cumulative Growth on Monthly Trends" }));
      const [first, second] = editor.getAllByRole("checkbox");
      expect(first).toBe(growth);
      expect(second).toBe(monthlyTrends);
    }
    await user.click(growth);
    expect(growth).not.toBeChecked();
    expect(editor.getAllByRole("checkbox")[0]).toBe(monthlyTrends);

    await saveEditor(user);
    expect(writes()).toEqual([]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(initial);
  });

  it("keeps the submitted widget order after a refresh confirms the reorder whose reply was lost", async () => {
    const initial: ReportWidgetPreferences = {
      ...serverResetDefaultsFixture,
      optionalWidgets: {
        monthlyTrends: serverResetDefaultsFixture.optionalWidgets.monthlyTrends,
        cumulativeGrowth: growthFirstWrite,
        categoryBreakdown: { enabled: false, order: 2, chartType: "bar" },
      },
    };
    const intendedOrder = { cumulativeGrowth: { order: 0 }, monthlyTrends: { order: 1 } };
    const expectedWrite = patch({ optionalWidgets: intendedOrder });
    const client = mount(<CustomizeDriver />, initial);
    const user = userEvent.setup();
    const editor = await openEditor(user);
    const monthlyTrends = editor.getByRole("checkbox", { name: "Enable Monthly Trends" });
    const growth = editor.getByRole("checkbox", { name: GROWTH_CHECKBOX });
    const category = editor.getByRole("checkbox", { name: "Enable Category Breakdown" });
    expect(editor.getAllByRole("checkbox")[0]).toBe(monthlyTrends);
    expect(growth).toBeChecked();
    expect(monthlyTrends).toBeChecked();
    expect(category).not.toBeChecked();

    let stored = initial;
    function applyOrderPatch(body: RequestInit["body"]) {
      const { optionalWidgets: changes } = JSON.parse(String(body)) as ReportWidgetPreferencesPatch;
      const { optionalWidgets } = stored;
      stored = {
        ...stored,
        optionalWidgets: {
          ...optionalWidgets,
          cumulativeGrowth: { ...optionalWidgets.cumulativeGrowth, ...changes?.cumulativeGrowth },
          monthlyTrends: { ...optionalWidgets.monthlyTrends, ...changes?.monthlyTrends },
        },
      };
      return stored;
    }
    mocks.api.mockImplementationOnce(async (_path, { body }) => {
      applyOrderPatch(body);
      throw new TypeError("Connection closed after sending the layout");
    }).mockImplementationOnce(async (_path, { body }) => reply(applyOrderPatch(body)));
    await user.click(editor.getByRole("button", { name: "Drop Cumulative Growth on Monthly Trends" }));
    const [first, second] = editor.getAllByRole("checkbox");
    expect(first).toBe(growth);
    expect(second).toBe(monthlyTrends);
    await user.click(editor.getByRole("button", { name: "Save Changes" }));
    await editor.findByRole("button", { name: "Retry Save" });
    expect(writes()).toEqual([expectedWrite]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(initial);

    // A separate visibility change lets the rendered modal prove it consumed this GET.
    const refreshed = {
      ...stored,
      optionalWidgets: {
        ...stored.optionalWidgets,
        categoryBreakdown: { ...stored.optionalWidgets.categoryBreakdown, enabled: true },
      },
    };
    stored = refreshed;
    const readsBeforeRefresh = mocks.read.mock.calls.length;
    mocks.read.mockResolvedValueOnce(Response.json(reply(refreshed)));
    await act(async () => {
      await client.refetchQueries({ queryKey: PREFS_KEY, exact: true }, { throwOnError: true });
    });
    expect(mocks.read).toHaveBeenCalledTimes(readsBeforeRefresh + 1);
    expect(mocks.read.mock.calls[readsBeforeRefresh][0]).toBe("/api/settings/report-widgets");
    expect(client.getQueryData(PREFS_KEY)).toEqual(refreshed);

    await waitFor(() => expect(category).toBeChecked());
    const [refreshedFirst, refreshedSecond] = editor.getAllByRole("checkbox");
    expect(refreshedFirst).toBe(growth);
    expect(refreshedSecond).toBe(monthlyTrends);
    expect(writes()).toEqual([expectedWrite]);

    await user.click(editor.getByRole("button", { name: "Retry Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(writes()).toEqual([expectedWrite, expectedWrite]);
    expect(stored).toEqual(refreshed);
    expect(client.getQueryData(PREFS_KEY)).toEqual(refreshed);

    const reopened = await openEditor(user);
    const [savedFirst, savedSecond] = reopened.getAllByRole("checkbox");
    expect(savedFirst).toBe(reopened.getByRole("checkbox", { name: GROWTH_CHECKBOX }));
    expect(savedSecond).toBe(reopened.getByRole("checkbox", { name: "Enable Monthly Trends" }));
  });

  it("ignores unavailable drops and saves order only for registered widgets already in the layout", async () => {
    const client = mount(<CustomizeDriver />, olderPartial);
    const user = userEvent.setup();
    const editor = await openEditor(user);
    expect(editor.getByRole("checkbox", { name: "Enable Category Breakdown" })).not.toBeChecked();
    expect(editor.getByRole("checkbox", { name: GROWTH_CHECKBOX })).not.toBeChecked();
    expect(editor.queryByRole("checkbox", { name: /futureOptionalWidget|netWorthTimeline/i })).not.toBeInTheDocument();
    expect(editor.getAllByRole("button", { name: "Drag to reorder" })).toHaveLength(3);

    await user.click(editor.getByRole("button", { name: "Drop Cumulative Growth on Monthly Trends" }));
    await user.click(editor.getByRole("button", { name: "Drop Monthly Trends on Cumulative Growth" }));
    await user.click(editor.getByRole("button", { name: "Drop unknown widget on Monthly Trends" }));
    await saveEditor(user);
    expect(writes()).toEqual([]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(olderPartial);

    const reopened = await openEditor(user);
    const reordered = {
      ...olderPartial,
      optionalWidgets: {
        ...olderPartial.optionalWidgets,
        categoryBreakdown: { ...olderPartial.optionalWidgets.categoryBreakdown, order: 0 },
        monthlyTrends: { ...olderPartial.optionalWidgets.monthlyTrends, order: 1 },
        forecast: { ...olderPartial.optionalWidgets.forecast, order: 2 },
      },
    };
    mocks.api.mockResolvedValueOnce(reply(reordered));
    await user.click(reopened.getByRole("button", { name: "Drop Category Breakdown on Monthly Trends" }));
    expect(reopened.getByRole("checkbox", { name: "Enable Category Breakdown" })).not.toBeChecked();
    expect(reopened.getByRole("checkbox", { name: GROWTH_CHECKBOX })).not.toBeChecked();
    await saveEditor(user);
    expect(writes()).toEqual([patch({
      optionalWidgets: { categoryBreakdown: { order: 0 }, monthlyTrends: { order: 1 }, forecast: { order: 2 } },
    })]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(reordered);
  });

  it.each([
    {
      description: "enabling Category Breakdown after moving new Growth on the reset layout",
      initial: serverResetDefaultsFixture,
      enableBeforeDrop: GROWTH_CHECKBOX,
      drop: "Drop Cumulative Growth on Monthly Trends",
      enableAfterDrop: "Enable Category Breakdown",
      order: [GROWTH_CHECKBOX, "Enable Monthly Trends", "Enable Category Breakdown"],
      expectedWrite: patch({ optionalWidgets: {
        cumulativeGrowth: { ...growthFirstWrite, order: 0 },
        monthlyTrends: { order: 8 },
        categoryBreakdown: { enabled: true, order: 9, chartType: "default" },
      } }),
    },
    {
      description: "enabling Growth after moving stored Category Breakdown on an older layout",
      initial: olderPartial,
      enableBeforeDrop: undefined,
      drop: "Drop Category Breakdown on Monthly Trends",
      enableAfterDrop: GROWTH_CHECKBOX,
      order: ["Enable Category Breakdown", GROWTH_CHECKBOX, "Enable Monthly Trends", "Enable Forecast"],
      expectedWrite: patch({ optionalWidgets: {
        cumulativeGrowth: growthFirstWrite,
        monthlyTrends: { order: 2 },
        categoryBreakdown: { order: 0 },
        forecast: { order: 3 },
      } }),
    },
  ])("saves the preview order when $description", async ({ initial, enableBeforeDrop, drop, enableAfterDrop, order, expectedWrite }) => {
    const client = mount(<CustomizeDriver />, initial);
    const user = userEvent.setup();
    const editor = await openEditor(user);
    const visibleOrder = (scope: typeof editor) =>
      scope.getAllByRole("checkbox").slice(0, order.length).map(checkbox => checkbox.getAttribute("aria-label"));

    if (enableBeforeDrop) {
      const checkbox = editor.getByRole("checkbox", { name: enableBeforeDrop });
      expect(checkbox).not.toBeChecked();
      await user.click(checkbox);
      expect(checkbox).toBeChecked();
    }
    await user.click(editor.getByRole("button", { name: drop }));
    const lateEnable = editor.getByRole("checkbox", { name: enableAfterDrop });
    expect(lateEnable).not.toBeChecked();
    await user.click(lateEnable);
    expect(lateEnable).toBeChecked();
    expect(visibleOrder(editor)).toEqual(order);
    expect(writes()).toEqual([]);

    let stored = initial;
    mocks.api.mockImplementationOnce(async (_path, { body }) => {
      const submitted = JSON.parse(String(body)) as ReportWidgetPreferencesPatch;
      const optionalWidgets = { ...stored.optionalWidgets };
      for (const [id, fields] of Object.entries(submitted.optionalWidgets ?? {})) {
        optionalWidgets[id] = { ...optionalWidgets[id], ...fields };
      }
      stored = { ...stored, optionalWidgets };
      return reply(stored);
    });
    await saveEditor(user);
    expect(writes()).toEqual([expectedWrite]);
    const changes = expectedWrite.body.optionalWidgets ?? {};
    const untouched = (preferences: ReportWidgetPreferences) => Object.fromEntries(
      Object.entries(preferences.optionalWidgets).filter(([id]) => !Object.hasOwn(changes, id)),
    );
    expect(untouched(stored)).toEqual(untouched(initial));
    const storedOrders = Object.values(stored.optionalWidgets).map(widget => widget.order);
    expect(new Set(storedOrders).size).toBe(storedOrders.length);
    expect(client.getQueryData(PREFS_KEY)).toEqual(stored);
    expect(visibleOrder(await openEditor(user))).toEqual(order);
  });

  it("only offers gallery controls for supported widgets and enables an absent optional widget", async () => {
    const client = mount(
      <WidgetGalleryModal><button type="button">Open widget gallery</button></WidgetGalleryModal>,
      olderPartial,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Open widget gallery" }));
    const gallery = within(await screen.findByRole("dialog", { name: "Customize Dashboard" }));

    expect(gallery.getByRole("switch", { name: "Show Summary Cards" })).toBeChecked();
    expect(gallery.getByRole("switch", { name: "Show Monthly Trends" })).toBeChecked();
    expect(gallery.getByRole("switch", { name: "Show Category Breakdown" })).not.toBeChecked();
    expect(gallery.getByRole("switch", { name: "Show DTI Trend" })).not.toBeChecked();
    expect(gallery.getByRole("switch", { name: "Show Net Worth Trend" })).not.toBeChecked();
    expect(gallery.queryByRole("switch", { name: /future.?core.?widget|future.?optional.?widget|net.?worth.?timeline/i })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);

    const enabled = { ...olderPartial, optionalWidgets: { ...olderPartial.optionalWidgets, cumulativeGrowth: growthFirstWrite } };
    const disabled = {
      ...enabled, optionalWidgets: { ...enabled.optionalWidgets, cumulativeGrowth: { ...growthFirstWrite, enabled: false } },
    };
    const growth = gallery.getByRole("switch", { name: GROWTH_SWITCH });
    expect(growth).not.toBeChecked();
    mocks.api.mockResolvedValueOnce(reply(enabled));
    await user.click(growth);
    await waitFor(() => expect(gallery.getByRole("switch", { name: GROWTH_SWITCH })).toBeChecked());
    expect(writes()).toEqual([patch({ optionalWidgets: { cumulativeGrowth: growthFirstWrite } })]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(enabled);

    mocks.api.mockResolvedValueOnce(reply(disabled));
    await waitFor(() => expect(gallery.getByRole("switch", { name: GROWTH_SWITCH })).toBeEnabled());
    await user.click(gallery.getByRole("switch", { name: GROWTH_SWITCH }));
    await waitFor(() => expect(gallery.getByRole("switch", { name: GROWTH_SWITCH })).not.toBeChecked());
    expect(writes()).toEqual([
      patch({ optionalWidgets: { cumulativeGrowth: growthFirstWrite } }),
      patch({ optionalWidgets: { cumulativeGrowth: { enabled: false } } }),
    ]);
    expect(client.getQueryData(PREFS_KEY)).toEqual(disabled);
  });
});
