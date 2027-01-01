import { useState } from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CustomizeDashboardModal, type WidgetConfig } from "../CustomizeDashboardModal";

const title = "Customize dashboard";
const unbroken = "AReallyLongSavedWidgetNameThatCannotWrapAtAnOrdinaryWordBoundary";
const longName = "Budget Summary for the full household review and planning period";
const widgets: WidgetConfig[] = [
  { id: "weekly-recap", label: "Weekly Recap", enabled: true },
  { id: "budget-summary", label: longName, enabled: false },
  { id: "spending-category", label: unbroken, enabled: true },
];

afterEach(cleanup);

function setup() {
  const toggle = vi.fn();
  const openChange = vi.fn();
  function Harness() {
    const [open, setOpen] = useState(false);
    const [layout, setLayout] = useState(widgets);
    return <>
      <button type="button" onClick={() => setOpen(true)}>Customize</button>
      <CustomizeDashboardModal open={open} widgets={layout} onOpenChange={next => {
        openChange(next);
        setOpen(next);
      }} onToggleWidget={id => {
        toggle(id);
        setLayout(current => current.map(widget => widget.id === id ? { ...widget, enabled: !widget.enabled } : widget));
      }} />
    </>;
  }
  const user = userEvent.setup();
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Customize" });
  return { user, trigger, toggle, openChange };
}

it("wraps saved names in a single scrollable column at narrow widths and associates each row label with its switch", async () => {
  const { user, trigger, toggle, openChange } = setup();
  await user.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: title });
  const modal = within(dialog);

  expect(dialog).toHaveAccessibleDescription("Select the widgets you want to see on your dashboard");
  expect(dialog).toHaveClass("overflow-y-auto", "grid-cols-1");
  expect(modal.getByRole("heading", { name: title }).parentElement).toHaveClass("pr-10");
  expect(modal.getByRole("button", { name: "Close" })).toBeVisible();
  expect(modal.getAllByRole("switch")).toHaveLength(widgets.length);

  const label = modal.getByText(unbroken, { exact: true });
  const control = modal.getByRole("switch", { name: unbroken });
  expect(label.tagName).toBe("LABEL");
  expect(label).toHaveAttribute("for", control.id);
  expect(label).not.toContainElement(control);
  expect(label).toHaveClass("min-h-11", "[overflow-wrap:anywhere]");
  expect(label.parentElement?.parentElement).toHaveClass("grid-cols-1", "sm:grid-cols-2");
  expect(modal.getByText(longName, { exact: true })).toHaveClass("[overflow-wrap:anywhere]");
  expect(dialog.querySelector(".cursor-grab")).toBeNull();

  await user.click(modal.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).not.toBeInTheDocument());
  expect(openChange.mock.calls).toEqual([[false]]);
  expect(toggle).not.toHaveBeenCalled();
});

it("toggles only the focused widget once per keyboard action and restores focus after Escape", async () => {
  const { user, trigger, toggle, openChange } = setup();
  await user.tab();
  expect(trigger).toHaveFocus();
  await user.keyboard("{Enter}");
  const modal = within(await screen.findByRole("dialog", { name: title }));
  const recap = modal.getByRole("switch", { name: "Weekly Recap" });
  const budget = modal.getByRole("switch", { name: longName });
  const spending = modal.getByRole("switch", { name: unbroken });

  expect(recap).toHaveFocus();
  expect(recap).toBeChecked();
  expect(budget).not.toBeChecked();
  await user.keyboard("[Space]");
  expect(toggle.mock.calls).toEqual([["weekly-recap"]]);
  expect(recap).not.toBeChecked();
  expect(budget).not.toBeChecked();
  expect(spending).toBeChecked();

  await user.tab();
  expect(budget).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(toggle.mock.calls).toEqual([["weekly-recap"], ["budget-summary"]]);
  expect(budget).toBeChecked();
  expect(recap).not.toBeChecked();
  expect(spending).toBeChecked();

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).not.toBeInTheDocument());
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(openChange.mock.calls).toEqual([[false]]);
  expect(toggle).toHaveBeenCalledTimes(2);
});

it("activates a row label and its direct switch once each and dismisses without another change", async () => {
  const { user, trigger, toggle, openChange } = setup();
  await user.click(trigger);
  const modal = within(await screen.findByRole("dialog", { name: title }));
  const spending = modal.getByRole("switch", { name: unbroken });
  const budget = modal.getByRole("switch", { name: longName });
  const recap = modal.getByRole("switch", { name: "Weekly Recap" });

  await user.click(modal.getByText(unbroken, { exact: true }));
  expect(toggle.mock.calls).toEqual([["spending-category"]]);
  expect(spending).not.toBeChecked();
  expect(recap).toBeChecked();
  expect(budget).not.toBeChecked();

  await user.click(budget);
  expect(toggle.mock.calls).toEqual([["spending-category"], ["budget-summary"]]);
  expect(budget).toBeChecked();
  expect(recap).toBeChecked();
  expect(spending).not.toBeChecked();

  await user.click(modal.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).not.toBeInTheDocument());
  expect(openChange.mock.calls).toEqual([[false]]);
  expect(toggle).toHaveBeenCalledTimes(2);

  await user.click(trigger);
  const reopened = within(await screen.findByRole("dialog", { name: title }));
  expect(reopened.getByRole("switch", { name: longName })).toBeChecked();
  expect(reopened.getByRole("switch", { name: unbroken })).not.toBeChecked();
  expect(toggle).toHaveBeenCalledTimes(2);
});
