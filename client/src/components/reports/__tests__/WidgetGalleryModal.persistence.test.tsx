import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WidgetGalleryModal } from "../WidgetGalleryModal";

const mocks = vi.hoisted(() => ({ toggle: vi.fn(), reset: vi.fn() }));
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useReportWidgetPreferences: () => ({ data: { coreWidgets: { summaryCards: { enabled: true, order: 0 } }, optionalWidgets: {}, customCharts: [] } }),
  useWidgetToggle: () => ({ toggleWidget: mocks.toggle }),
  useResetReportWidgetPreferences: () => ({ mutateAsync: mocks.reset }),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("keeps the gallery open on a failed reset and offers a working retry", async () => {
  let resolve!: () => void;
  const diagnostic = "Private gallery reset diagnostic";
  mocks.reset.mockRejectedValueOnce(Object.assign(new Error(diagnostic), { status: 503 }))
    .mockReturnValueOnce(new Promise<void>(yes => { resolve = yes; }));
  const close = vi.fn();
  render(<WidgetGalleryModal open onOpenChange={close} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reset Defaults" })); });
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^We couldn't confirm your report change\. Check the current report preferences before retrying\.$/,
  );
  expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
  expect(screen.getByText(/custom charts.*retained/i)).toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry Reset" }));
  expect(screen.getByRole("button", { name: "Resetting…" })).toBeDisabled();
  expect(screen.getByRole("switch")).toBeDisabled();
  await act(async () => { resolve(); });
  expect(close).toHaveBeenCalledWith(false);
});

it("surfaces a failed toggle without changing the acknowledged switch and retries that exact action", async () => {
  const diagnostic = "Private gallery authorization diagnostic";
  mocks.toggle.mockRejectedValueOnce(Object.assign(new Error(diagnostic), { status: 403, code: "FORBIDDEN" }))
    .mockResolvedValueOnce(undefined);
  render(<WidgetGalleryModal open />);
  await act(async () => { fireEvent.click(screen.getByRole("switch")); });
  expect(screen.getByRole("alert")).toHaveTextContent(/^You don't have permission to do this in this household\.$/);
  expect(screen.queryByText(diagnostic)).not.toBeInTheDocument();
  expect(screen.getByRole("switch")).toBeChecked();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Change" })); });
  expect(mocks.toggle).toHaveBeenNthCalledWith(2, "coreWidgets", "summaryCards", false);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
