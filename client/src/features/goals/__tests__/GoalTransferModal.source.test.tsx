/** What the Transfer / Contribute dialog may send: a source and a target that are really chosen, in the source's currency. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { webcrypto } from "node:crypto";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Goal } from "@/hooks/useGoals";
import { GoalTransferModal } from "../components/GoalTransferModal";

const mocks = vi.hoisted(() => ({ contribute: vi.fn(), transfer: vi.fn(), toast: vi.fn() }));
const goalRow = (id: string, name: string, currency = "ZMW") => ({ id, name, type: "save_up", currency,
  currentAmount: "0.00", targetAmount: "1000.00", isArchived: false });
const rainyDay = goalRow("rainy", "Rainy day");
vi.mock("@/hooks/useGoals", () => ({
  useGoals: () => ({ data: [goalRow("rainy", "Rainy day"), goalRow("holiday", "Holiday"), goalRow("trip", "Trip", "USD"), goalRow("car", "Car", "USD")] }),
  useTransferBetweenGoals: () => ({ mutateAsync: mocks.transfer, isPending: false }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: [{ id: "dollars", name: "Dollars", type: "savings", currency: "USD" }] }) }));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({ data: undefined }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("../hooks/useContributeFromAccount", () => ({
  isOverfundRefusal: () => false,
  useContributeFromAccount: () => ({ mutateAsync: mocks.contribute, isPending: false }),
}));
// Radix Select does not open in jsdom; a native select keeps the real form and tabs under test.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (value: string) => void; children?: ReactNode }) => (
    <select value={value ?? ""} onChange={(event) => onValueChange?.(event.target.value)}><option value="">Choose</option>{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => <option value={value}>{children}</option>,
}));

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue({});
  // The existing dialog has no description; keep that unrelated warning explicit.
  globalThis.expectConsoleMessage?.("warn", /Missing `Description` or `aria-describedby/);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const source = () => screen.getAllByRole("combobox")[0];
const target = () => screen.getAllByRole("combobox")[1];
const submit = () => screen.getByRole("button", { name: "Transfer" });

describe("GoalTransferModal source and target", () => {
  it("asks for an account when a goal's dialog switches to From Account, and pays into that goal", async () => {
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
    await user.selectOptions(target(), "holiday");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    expect(submit()).toBeEnabled();

    await user.click(screen.getByRole("tab", { name: "From Account" }));
    expect(source()).toHaveValue("");
    expect(target()).toHaveValue("rainy");
    expect(submit()).toBeDisabled();

    await user.selectOptions(source(), "dollars");
    await user.click(submit());
    await waitFor(() => expect(mocks.contribute).toHaveBeenCalledOnce());
    expect(mocks.contribute.mock.calls[0][0]).toMatchObject({ accountId: "dollars", amount: { amount: "10.55", currency: "USD" } });
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ description: "Added 10.55 USD to Rainy day." }));

    await user.click(screen.getByRole("tab", { name: "Between Goals" }));
    expect(source()).toHaveValue("rainy");
    expect(target()).toHaveValue("");
    expect(submit()).toBeDisabled();
  });

  it("drops a target the newly chosen source goal cannot pay", async () => {
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} />);
    await user.selectOptions(source(), "rainy");
    await user.selectOptions(target(), "holiday");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    await user.selectOptions(source(), "trip");
    expect(target()).toHaveValue("");
    expect(submit()).toBeDisabled();
    await user.selectOptions(target(), "car");
    await user.click(submit());
    await waitFor(() => expect(mocks.transfer).toHaveBeenCalledOnce());
    expect(mocks.transfer.mock.calls[0][0]).toMatchObject({ fromGoalId: "trip", toGoalId: "car", amount: { amount: "10.55", currency: "USD" } });
  });
});
