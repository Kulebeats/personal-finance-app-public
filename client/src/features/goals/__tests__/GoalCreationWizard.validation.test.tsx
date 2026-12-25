import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HouseholdCalendarZone } from "@/components/session/HouseholdCalendarZone";
import { getCalendarTimeZone, householdCalendarToday, setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { GoalCreationWizard } from "../components/GoalCreationWizard";

const mocks = vi.hoisted(() => ({ create: vi.fn(), assign: vi.fn(), close: vi.fn(), pending: false,
  householdZone: null as string | null,
  accounts: [] as Array<{ id: string; name: string; type: string; currency: string; balance: string }> }));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: mocks.accounts, isLoading: false }) }));
vi.mock("@/hooks/use-settings", async (original) => ({
  ...await original<typeof import("@/hooks/use-settings")>(),
  useHousehold: () => ({
    data: mocks.householdZone ? { household: { timeZone: mocks.householdZone } } : undefined,
    isLoading: mocks.householdZone === null,
  }),
}));
vi.mock("@/hooks/useGoals", () => ({
  useCreateGoal: () => ({ mutate: mocks.create, mutateAsync: mocks.create, isPending: mocks.pending }),
  useAssignAccountForGoal: () => ({ mutateAsync: mocks.assign }),
  useAvailableFunds: () => ({ data: [] }),
}));
vi.mock("@/contexts/SettingsContext", () => ({ useFormatters: () => ({ currency: "ZMW", formatCurrency: (value: number) => `K${value}` }) }));
vi.mock("../components/GoalImagePicker", () => ({ GoalImagePicker: () => null }));
beforeEach(() => { vi.clearAllMocks(); mocks.pending = false; mocks.accounts = []; mocks.create.mockResolvedValue({ id: "created-goal" }); });
afterEach(cleanup);

describe("Goal creation required-field feedback", () => {
  it("announces why Continue cannot proceed and links to the missing inputs", async () => {
    const user = userEvent.setup();
    render(<GoalCreationWizard open onClose={mocks.close} />);
    screen.getByRole("button", { name: "Continue" }).focus();
    await user.keyboard("{Enter}");
    const summary = screen.getByRole("alert");
    expect(summary).toHaveTextContent("Enter a goal name");
    expect(summary).toHaveTextContent("Enter a target amount");
    expect(summary).toHaveTextContent("Specify the goal type");
    expect(summary).toHaveFocus();
    const name = screen.getByLabelText("Goal name");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAccessibleDescription("Enter a goal name");
    screen.getByRole("link", { name: "Enter a goal name" }).focus();
    await user.keyboard("{Enter}");
    expect(name).toHaveFocus();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.assign).not.toHaveBeenCalled();
  });

  it("removes corrected errors and advances without losing entered details", async () => {
    const user = userEvent.setup();
    render(<GoalCreationWizard open onClose={mocks.close} />);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: "Family holiday" } });
    expect(screen.getByLabelText("Goal name")).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByText("Enter a goal name")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Please specify"), { target: { value: "Trip" } });
    fireEvent.change(screen.getByLabelText("Target amount"), { target: { value: "123.45" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(mocks.create).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Create goal" }));
    await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ type: "save_up", name: "Family holiday", goalType: "Trip", targetAmount: { amount: "123.45", currency: "ZMW" } }));
    expect(mocks.assign).not.toHaveBeenCalled();
  });

  it("offers only accounts in the goal's currency, which are all the server accepts", async () => {
    const user = userEvent.setup();
    mocks.accounts = [
      { id: "kwacha", name: "Wallet", type: "cash", currency: "ZMW", balance: "10.00" },
      { id: "dollars", name: "Dollar savings", type: "savings", currency: "USD", balance: "99.00" },
    ];
    render(<GoalCreationWizard open onClose={mocks.close} />);
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: "Family holiday" } });
    fireEvent.change(screen.getByLabelText("Please specify"), { target: { value: "Trip" } });
    fireEvent.change(screen.getByLabelText("Target amount"), { target: { value: "123.45" } });
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByRole("combobox", { name: "Assignment for account 1: Wallet" })).toBeInTheDocument();
    expect(screen.queryByText("Dollar savings")).not.toBeInTheDocument();
    expect(screen.getByText("This goal is in ZMW, so only ZMW accounts are listed.")).toBeInTheDocument();
  });

  it("announces all missing pay-down fields and associates the debt selector", async () => {
    const user = userEvent.setup();
    render(<GoalCreationWizard open initialType="pay_down" onClose={mocks.close} />);
    await user.click(screen.getByRole("button", { name: "Create goal" }));
    for (const message of ["Enter a goal name", "Select a debt account", "Enter an interest rate", "Enter a minimum payment", "Enter a monthly payment"]) {
      expect(screen.getByRole("alert")).toHaveTextContent(message);
    }
    expect(screen.getByLabelText("Debt account")).toHaveAccessibleDescription("Select a debt account");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("accepts explicitly entered zero interest and minimum payment without inventing defaults", async () => {
    const user = userEvent.setup();
    mocks.accounts = [{ id: "debt-a", name: "Loan account", type: "loan", currency: "ZMW", balance: "-200" }];
    render(<GoalCreationWizard open initialType="pay_down" onClose={mocks.close} />);
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: "Loan payoff" } });
    await user.click(screen.getByLabelText("Debt account"));
    await user.click(screen.getByRole("option", { name: "Loan account" }));
    fireEvent.change(screen.getByLabelText("Interest rate (%)"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Minimum payment"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Monthly payment"), { target: { value: "25" } });
    await user.click(screen.getByRole("button", { name: "Create goal" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ type: "pay_down", interestRate: "0", minimumPayment: { amount: "0", currency: "ZMW" }, monthlyPayment: { amount: "25", currency: "ZMW" } }), expect.any(Object));
  });

  it("reports investment requirements and submits corrected fields", async () => {
    const user = userEvent.setup();
    render(<GoalCreationWizard open initialType="investment" onClose={mocks.close} />);
    await user.click(screen.getByRole("button", { name: "Create goal" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a target amount");
    expect(screen.getByLabelText("Target amount")).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: "Invest" } });
    fireEvent.change(screen.getByLabelText("Target amount"), { target: { value: "500" } });
    await user.click(screen.getByRole("button", { name: "Create goal" }));
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ type: "investment", name: "Invest", targetAmount: { amount: "500", currency: "ZMW" } }), expect.any(Object));
  });

  it("clears validation on type changes and on close/reopen", async () => {
    const user = userEvent.setup();
    const view = render(<GoalCreationWizard open onClose={mocks.close} />);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("tab", { name: "Investment" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create goal" }));
    expect(screen.getByRole("alert")).toHaveFocus();
    view.rerender(<GoalCreationWizard open={false} onClose={mocks.close} />);
    view.rerender(<GoalCreationWizard open onClose={mocks.close} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Goal name")).toHaveValue("");
  });

  it("keeps submission disabled while the existing mutation is pending", () => {
    mocks.pending = true;
    render(<GoalCreationWizard open onClose={mocks.close} />);
    expect(screen.getByRole("button", { name: "Creating..." })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Creating..." }));
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("Goal creation allocation calendar", () => {
  beforeEach(() => {
    mocks.householdZone = "Africa/Lusaka";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-04-15T12:00:00Z"));
  });

  afterEach(async () => {
    cleanup();
    mocks.householdZone = null;
    setHouseholdCalendarTimeZone(null);
    setCalendarTimeZone(null);
    vi.useRealTimers();
    await Promise.resolve();
  });

  function targetDateRefusal(message: string) {
    return Object.assign(new Error("Invalid target date"), {
      code: "VALIDATION_ERROR", fields: [{ field: "targetDate", message }],
    });
  }

  function openAllocation(targetDate: string, startDate = "") {
    const tree = () => (
      <HouseholdCalendarZone><GoalCreationWizard open initialType="save_up" onClose={mocks.close} /></HouseholdCalendarZone>
    );
    const view = render(tree());
    const dialog = () => within(screen.getByRole("dialog", { name: "Create a goal" }));

    fireEvent.change(dialog().getByLabelText("Goal name"), { target: { value: "Emergency savings" } });
    fireEvent.change(dialog().getByLabelText("Please specify"), { target: { value: "Reserve" } });
    fireEvent.change(dialog().getByLabelText("Target amount"), { target: { value: "600" } });
    const dateInput = dialog().getByLabelText("Target date (optional)");
    fireEvent.change(dateInput, { target: { value: targetDate } });
    expect(dateInput).toHaveValue(targetDate);
    if (startDate) fireEvent.change(dialog().getByLabelText("Start date (optional)"), { target: { value: startDate } });
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));

    expect(dialog().queryByRole("alert")).not.toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Create goal" })).toBeEnabled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.assign).not.toHaveBeenCalled();
    return { dialog, refreshHousehold: () => view.rerender(tree()) };
  }

  function allocationValues(dialog: ReturnType<typeof openAllocation>["dialog"]) {
    function valueNextTo(label: string) {
      const value = dialog().getByText(label, { exact: true }).nextElementSibling;
      expect(value).toBeVisible();
      return value?.textContent?.trim();
    }

    return {
      remaining: valueNextTo("Remaining to target"),
      months: valueNextTo("Months remaining"),
      amount: valueNextTo("Monthly needed"),
    };
  }

  it.each(["save_up", "investment"] as const)("helps correct a %s target that is already today in Lusaka", async (type) => {
    vi.setSystemTime(new Date("2026-03-31T22:30:00Z"));
    render(<HouseholdCalendarZone><GoalCreationWizard open initialType={type} onClose={mocks.close} /></HouseholdCalendarZone>);
    const name = screen.getByLabelText("Goal name");
    const amount = screen.getByLabelText("Target amount");
    const date = screen.getByLabelText(/^Target date/);
    fireEvent.change(name, { target: { value: "New goal" } });
    if (type === "save_up") fireEvent.change(screen.getByLabelText("Please specify"), { target: { value: "Reserve" } });
    fireEvent.change(amount, { target: { value: "600" } });
    fireEvent.change(date, { target: { value: "2026-04-01" } });
    const submit = () => fireEvent.click(screen.getByRole("button", { name: type === "save_up" ? "Continue" : "Create goal" }));

    submit();
    const message = "Choose a date after today in the household calendar.";
    expect(screen.getByRole("alert")).toHaveFocus();
    expect(date).toHaveAttribute("aria-invalid", "true");
    expect(date).toHaveAccessibleDescription(message);
    fireEvent.click(screen.getByRole("link", { name: message }));
    expect(date).toHaveFocus();
    expect(screen.queryByText("Months remaining")).not.toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();

    fireEvent.change(date, { target: { value: "2026-04-02" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(name).toHaveValue("New goal");
    expect(amount).toHaveDisplayValue("600");
    submit();
    if (type === "save_up") {
      fireEvent.click(screen.getByRole("button", { name: "Create goal" }));
      await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
    }
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ name: "New goal", type, targetDate: "2026-04-02" });
  });

  it("rechecks the day when Save Up has been left open on Assignments", () => {
    vi.setSystemTime(new Date("2026-04-15T21:59:59Z"));
    const { dialog } = openAllocation("2026-04-16");
    expect(allocationValues(dialog).months).toBe("1");
    vi.setSystemTime(new Date("2026-04-15T22:00:00Z"));
    fireEvent.click(dialog().getByRole("button", { name: "Create goal" }));

    expect(screen.getByLabelText("Target date (optional)"))
      .toHaveAccessibleDescription("Choose a date after today in the household calendar.");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("returns to the target date after a server refusal and keeps Save Up assignments for the retry", async () => {
    vi.setSystemTime(new Date("2026-04-15T12:00:00Z"));
    mocks.accounts = [{ id: "reserve", name: "Savings", type: "cash", currency: "ZMW", balance: "250" }];
    const message = "Choose a date after today in the household calendar.";
    mocks.create.mockRejectedValueOnce(targetDateRefusal(message));
    const { dialog } = openAllocation("2026-04-16");
    const user = userEvent.setup();
    await user.click(dialog().getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "Full balance (auto)" }));
    await user.click(dialog().getByRole("button", { name: "Create goal" }));

    const date = await screen.findByLabelText("Target date (optional)");
    expect(date).toHaveAccessibleDescription(message);
    expect(screen.getByLabelText("Goal name")).toHaveValue("Emergency savings");
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();

    fireEvent.change(date, { target: { value: "2026-04-17" } });
    await user.click(dialog().getByRole("button", { name: "Continue" }));
    expect(allocationValues(dialog).remaining).toBe("K350");
    await user.click(dialog().getByRole("button", { name: "Create goal" }));
    await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
    expect(mocks.create).toHaveBeenLastCalledWith(expect.objectContaining({ targetDate: "2026-04-17" }));
    expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
      goalId: "created-goal", data: expect.objectContaining({ accountId: "reserve", assignmentType: "full_balance" }),
    });
  });

  it("clears a Save Up target refusal when only the start date is corrected", async () => {
    const message = "Must be after start date";
    mocks.create.mockRejectedValueOnce(targetDateRefusal(message));
    const { dialog } = openAllocation("2026-04-20", "2026-04-22");
    const user = userEvent.setup();
    await user.click(dialog().getByRole("button", { name: "Create goal" }));
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ startDate: "2026-04-22", targetDate: "2026-04-20" }));

    const date = await screen.findByLabelText("Target date (optional)");
    expect(date).toHaveAccessibleDescription(message);
    fireEvent.change(screen.getByLabelText("Start date (optional)"), { target: { value: "2026-04-18" } });

    expect(date).toHaveValue("2026-04-20");
    expect(date).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(dialog().getByRole("button", { name: "Continue" }));
    await user.click(dialog().getByRole("button", { name: "Create goal" }));
    await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
    expect(mocks.create).toHaveBeenLastCalledWith(expect.objectContaining({ startDate: "2026-04-18", targetDate: "2026-04-20" }));
  });

  it("shows an Investment target refusal delivered through the mutation callback", async () => {
    const message = "Choose a date after today in the household calendar.";
    render(<HouseholdCalendarZone><GoalCreationWizard open initialType="investment" onClose={mocks.close} /></HouseholdCalendarZone>);
    const target = screen.getByLabelText("Target date");
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: "Invest" } });
    fireEvent.change(screen.getByLabelText("Target amount"), { target: { value: "500" } });
    fireEvent.change(target, { target: { value: "2026-04-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Create goal" }));

    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ targetDate: "2026-04-20" }),
      expect.objectContaining({ onError: expect.any(Function) }),
    );
    const callbacks = mocks.create.mock.calls[0][1] as { onError: (error: Error) => void };
    await act(async () => { callbacks.onError(targetDateRefusal(message)); });

    expect(screen.getByRole("alert")).toHaveFocus();
    expect(target).toHaveAccessibleDescription(message);
    expect(mocks.close).not.toHaveBeenCalled();
    fireEvent.change(target, { target: { value: "2026-04-21" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Goal name")).toHaveValue("Invest");
  });

  it("keeps the new tab and its focus when a pending Save Up date refusal arrives", async () => {
    let refuseSubmission!: (reason: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { refuseSubmission = reject; });
    mocks.create.mockReturnValueOnce(pending);
    const { dialog, refreshHousehold } = openAllocation("2026-04-20");
    const user = userEvent.setup();
    await user.click(dialog().getByRole("button", { name: "Create goal" }));
    expect(mocks.create).toHaveBeenCalledTimes(1);
    mocks.pending = true;
    refreshHousehold();
    expect(dialog().getByRole("button", { name: "Creating..." })).toBeDisabled();

    const investmentTab = dialog().getByRole("tab", { name: "Investment" });
    await user.click(investmentTab);
    expect(investmentTab).toHaveAttribute("aria-selected", "true");
    const investmentName = dialog().getByLabelText("Goal name");
    investmentName.focus();

    mocks.pending = false;
    await act(async () => { refuseSubmission(targetDateRefusal("Choose a date after today in the household calendar.")); });
    expect(investmentTab).toHaveAttribute("aria-selected", "true");
    expect(investmentName).toHaveFocus();
    expect(investmentName).not.toHaveAttribute("aria-invalid");
    expect(dialog().queryByRole("alert")).not.toBeInTheDocument();
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();

    await user.click(dialog().getByRole("tab", { name: "Save Up" }));
    expect(allocationValues(dialog).months).toBe("1");
    expect(dialog().queryByRole("alert")).not.toBeInTheDocument();
  });

  it("uses saved Lusaka April as today for a May 15 target at the March UTC boundary", () => {
    vi.setSystemTime(new Date("2026-03-31T22:30:00Z"));
    const { dialog } = openAllocation("2026-05-15");
    expect(getCalendarTimeZone()).toBe("Africa/Lusaka");
    expect(householdCalendarToday()).toBe("2026-04-01");

    expect(allocationValues(dialog)).toEqual({ remaining: "K600", months: "1", amount: "K600" });
  });

  it("uses the entered June month for a June 1 DATE target from mid-April", () => {
    const { dialog } = openAllocation("2026-06-01");
    expect(getCalendarTimeZone()).toBe("Africa/Lusaka");
    expect(householdCalendarToday()).toBe("2026-04-15");

    expect(allocationValues(dialog)).toEqual({ remaining: "K600", months: "2", amount: "K300" });
  });

  it("updates the open allocation when the saved Lusaka zone arrives", async () => {
    vi.setSystemTime(new Date("2026-03-31T22:30:00Z"));
    mocks.householdZone = null;
    const { dialog, refreshHousehold } = openAllocation("2026-05-15");
    const allocationLabel = dialog().getByText("Months remaining");

    mocks.householdZone = "Africa/Lusaka";
    await act(async () => { refreshHousehold(); });

    expect(dialog().getByText("Months remaining")).toBe(allocationLabel);
    expect(householdCalendarToday()).toBe("2026-04-01");
    expect(allocationValues(dialog)).toEqual({ remaining: "K600", months: "1", amount: "K600" });
  });

  it("uses at least one month for a same-month target", () => {
    const { dialog } = openAllocation("2026-04-20");

    expect(allocationValues(dialog)).toEqual({ remaining: "K600", months: "1", amount: "K600" });
  });

  it("omits the month count and monthly figure when the optional date is absent", () => {
    const { dialog } = openAllocation("");

    expect(allocationValues(dialog)).toEqual({ remaining: "K600", months: "--", amount: "--" });
  });

  it("omits the monthly figure when an assignment covers the full target", async () => {
    mocks.accounts = [{ id: "reserve", name: "Savings", type: "cash", currency: "ZMW", balance: "600" }];
    const { dialog } = openAllocation("2026-04-20");
    const user = userEvent.setup();
    await user.click(dialog().getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "Full balance (auto)" }));

    expect(allocationValues(dialog)).toEqual({ remaining: "K0", months: "1", amount: "--" });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.assign).not.toHaveBeenCalled();
  });
});
