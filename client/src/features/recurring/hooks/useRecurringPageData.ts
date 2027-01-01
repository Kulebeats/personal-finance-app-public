/**
 * useRecurringPageData Hook
 *
 * Centralizes data fetching, transformations, and handlers for Recurring page.
 * NOTE: Business logic (totals, calendar items) remains for now but should
 * ideally come from server API per enterprise patterns.
 */

import { useState, useCallback, useEffect, useRef, useSyncExternalStore, type SetStateAction } from "react";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { useFormatters } from "@/contexts/SettingsContext";
import { useHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { isParsableMoneyString } from "@/lib/money";
import { isCurrencyCode } from "@shared/denomination";
import { householdCalendarDate } from "@shared/household-calendar";
import { sumInCurrency } from "../recurringTotals";
import {
  useRecurring,
  useRecurringCalendar,
  useUpcomingBills,
  useDeleteRecurring,
  usePauseRecurring,
  useUpdateRecurring,
  useSkipRecurring,
  type RecurringTransaction,
  type UpdateRecurringInput,
} from "@/hooks/useRecurring";
import { DEFAULT_REMINDER_DAYS, parseReminderDays, type CalendarItem, type RecurringEditForm } from "../types";

function getEditUpdates(item: RecurringTransaction, form: RecurringEditForm): UpdateRecurringInput | undefined {
  const initialReminderDays = item.reminderDays ?? DEFAULT_REMINDER_DAYS;
  const reminderDays = parseReminderDays(form.reminderDays ?? String(initialReminderDays));
  if (reminderDays === undefined) return;
  const reminderEmail = form.reminderEmail;
  const nextDueDate = form.nextDueDate?.split("T")[0];
  const endDate = form.endDate?.split("T")[0] || null;
  const notes = form.notes || null;
  const updates: UpdateRecurringInput = {};

  if (form.name !== item.name) updates.name = form.name;
  if (form.frequency && form.frequency !== item.frequency) updates.frequency = form.frequency;
  if (nextDueDate !== undefined && nextDueDate !== item.nextDueDate.split("T")[0]) updates.nextDueDate = nextDueDate;
  if (endDate !== (item.endDate?.split("T")[0] || null)) updates.endDate = endDate;
  if (notes !== (item.notes || null)) updates.notes = notes;
  if (reminderDays !== initialReminderDays) updates.reminderDays = reminderDays;
  if (reminderEmail !== undefined && reminderEmail !== (item.reminderEmail ?? false)) updates.reminderEmail = reminderEmail;

  if (form.confirmDenomination) {
    if (!form.amount || !form.expectedDefinition) return;
    updates.confirmDenomination = true;
    updates.expectedDefinition = form.expectedDefinition;
    updates.amount = { amount: form.amount, currency: "ZMW" };
  } else if (item.verifiedCurrency === "ZMW" && form.amount !== item.amount.amount) {
    updates.amount = { amount: form.amount, currency: "ZMW" };
  }
  return updates;
}

export type UpcomingBillsStatus = "loading" | "offline" | "error" | "ready" | "last-saved";

function isUpcomingBill(row: RecurringTransaction) {
  return !!row && typeof row.id === "string" && typeof row.name === "string"
    && typeof row.nextDueDate === "string" && typeof row.frequency === "string" && typeof row.type === "string"
    && typeof row.amount?.amount === "string" && isParsableMoneyString(row.amount.amount)
    && (row.amount.currency === null || isCurrencyCode(row.amount.currency));
}

export function useRecurringPageData() {
  const [viewMode, setViewMode] = useState<"calendar" | "list">("calendar");
  const [selectedMonth, setSelectedMonth] = useState<Date | null>(null);
  const [showAllUpcoming, setShowAllUpcoming] = useState(false);
  const [deleteConfirm, setDeleteConfirm] =
    useState<RecurringTransaction | null>(null);
  const [editItem, setEditItemState] = useState<RecurringTransaction | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const editVersion = useRef(0);
  const inFlightEditSave = useRef<{ version: number } | null>(null);
  const setEditItem = useCallback((item: SetStateAction<RecurringTransaction | null>) => {
    // Closing or opening is a new edit session, including the same rule again.
    editVersion.current++;
    setIsSavingEdit(false);
    setEditItemState(item);
  }, []);
  useEffect(() => () => { inFlightEditSave.current = null; }, []);
  const [editForm, setEditFormState] = useState<RecurringEditForm>({
    name: "",
    amount: "",
    frequency: "",
  });
  const setEditForm = (form: SetStateAction<RecurringEditForm>) => {
    if (inFlightEditSave.current?.version !== editVersion.current) setEditFormState(form);
  };
  const { currency: defaultCurrency } = useFormatters();

  // API hooks
  const {
    data: recurringData, isLoading, error, fetchStatus: rulesFetchStatus, refetch: refetchRecurring,
  } = useRecurring({ includePaused: true });
  const upcomingQuery = useUpcomingBills(30);
  const online = useSyncExternalStore(
    subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline,
  );
  const recurringInitialOffline = !Array.isArray(recurringData) && (!online || rulesFetchStatus === "paused");
  const upcomingPaused = !online || upcomingQuery.fetchStatus === "paused";
  const upcomingFailed = upcomingQuery.isError || Boolean(upcomingQuery.error);
  const upcomingRows = upcomingQuery.data;
  // A failed refetch can retain its old data throughout a retry.
  const upcomingBills = !upcomingFailed && Array.isArray(upcomingRows) && upcomingRows.every(isUpcomingBill)
    ? upcomingRows
    : undefined;
  const upcomingStatus: UpcomingBillsStatus = (() => {
    if (upcomingBills) return upcomingPaused ? "last-saved" : "ready";
    if (upcomingPaused) return "offline";
    if (upcomingQuery.fetchStatus === "fetching") return "loading";
    return upcomingFailed || upcomingQuery.isSuccess ? "error" : "loading";
  })();
  const retryUpcoming = () => {
    if (upcomingStatus === "error" && isHouseholdActionOnline()) {
      void upcomingQuery.refetch({ cancelRefetch: false });
    }
  };
  const deleteRecurring = useDeleteRecurring();
  const pauseRecurring = usePauseRecurring();
  const updateRecurring = useUpdateRecurring();
  const skipRecurring = useSkipRecurring();

  // Calendar values
  const calendarZone = useHouseholdCalendarTimeZone();
  const [todayYear, todayMonth, today] = householdCalendarDate(new Date(), calendarZone).split("-").map(Number);
  const currentDate = selectedMonth ?? new Date(todayYear, todayMonth - 1, 1);
  const year = currentDate.getFullYear();
  const month = currentDate.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDayOfMonth = new Date(year, month, 1).getDay();
  const monthName = currentDate.toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });
  const isCurrentMonth = todayMonth === month + 1 && todayYear === year;
  const monthKey = `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}`;
  const calendar = useRecurringCalendar(
    { from: `${monthKey}-01`, to: `${monthKey}-${daysInMonth}` },
    viewMode === "calendar" && !isLoading && !error && !recurringInitialOffline,
  );
  const calendarItems: CalendarItem[] = (calendar.data ?? []).map(({ id, date, rule, amount, status }) => ({
    id, day: Number(date.slice(8)), name: rule.name, amount, status, isPaused: rule.isPaused, raw: rule,
  }));

  // The management list includes paused rules. Totals and scheduled counts use active rules.
  const activeRules = (recurringData ?? []).filter((rule) => !rule.isPaused);
  const { total: totalRecurring, excludedCount: excludedFromTotals } =
    sumInCurrency(activeRules.map((rule) => rule.amount), defaultCurrency);
  const billsTotal = sumInCurrency(activeRules.filter((rule) => rule.type === "expense").map((rule) => rule.amount), defaultCurrency).total;
  const incomeTotal = sumInCurrency(activeRules.filter((rule) => rule.type === "income").map((rule) => rule.amount), defaultCurrency).total;
  const upcomingCount = upcomingBills?.length || 0;
  const upcoming = sumInCurrency((upcomingBills ?? []).map((r) => r.amount), defaultCurrency);
  const upcomingTotal = upcoming.total;
  const upcomingExcluded = upcoming.excludedCount;

  // Handlers
  const navigateMonth = (delta: number) =>
    setSelectedMonth(new Date(year, month + delta, 1));
  const handlePauseToggle = (item: RecurringTransaction) =>
    pauseRecurring.mutate({ id: item.id, pause: !item.isPaused });
  const handleSkip = (item: RecurringTransaction) =>
    skipRecurring.mutate({ id: item.id, occurrenceDate: item.nextDueDate });
  const handleDelete = (item: RecurringTransaction) => setDeleteConfirm(item);
  const confirmDelete = () => {
    if (deleteConfirm) {
      deleteRecurring.mutate(deleteConfirm.id);
      setDeleteConfirm(null);
    }
  };
  const handleEdit = (item: RecurringTransaction) => {
    setEditFormState({
      name: item.name,
      amount: item.amount.amount,
      expectedDefinition: item.definitionToken,
      frequency: item.frequency,
      nextDueDate: item.nextDueDate,
      endDate: item.endDate || undefined,
      notes: item.notes || undefined,
      reminderDays: String(item.reminderDays ?? DEFAULT_REMINDER_DAYS),
      reminderEmail: item.reminderEmail ?? false,
    });
    setEditItem(item);
  };
  const handleSaveEdit = () => {
    if (!editItem || inFlightEditSave.current || updateRecurring.isPending) return;
    const data = getEditUpdates(editItem, editForm);
    if (!data) return;
    if (Object.keys(data).length === 0) {
      setEditItem(null);
      return;
    }
    // The request stays in flight after closing, while only its original form is locked.
    const attempt = { version: editVersion.current };
    inFlightEditSave.current = attempt;
    setIsSavingEdit(true);
    const finishEditSave = () => {
      if (inFlightEditSave.current !== attempt) return false;
      inFlightEditSave.current = null;
      if (editVersion.current !== attempt.version) return false;
      setIsSavingEdit(false);
      return true;
    };
    updateRecurring.mutate(
      { id: editItem.id, data },
      {
        onSuccess: () => { if (finishEditSave()) setEditItem(null); },
        onError: () => {
          if (!finishEditSave() || !editForm.confirmDenomination) return;
          setEditFormState(current => ({ ...current, amount: "", confirmDenomination: false, expectedDefinition: undefined }));
          setEditItem(null);
          void refetchRecurring();
        },
      },
    );
  };

  return {
    viewMode,
    setViewMode,
    currentDate,
    showAllUpcoming,
    setShowAllUpcoming,
    deleteConfirm,
    setDeleteConfirm,
    editItem,
    setEditItem,
    editForm,
    setEditForm,
    isSavingEdit,
    recurringData,
    isLoading,
    error,
    recurringInitialOffline,
    upcomingBills,
    upcomingStatus,
    retryUpcoming,
    calendarItems,
    calendarLoading: calendar.isLoading,
    calendarUnavailable: calendar.isError,
    retryCalendar: calendar.refetch,
    daysInMonth,
    firstDayOfMonth,
    monthName,
    today,
    isCurrentMonth,
    totalRecurring,
    activeRecurringCount: activeRules.length,
    excludedFromTotals,
    billsTotal,
    incomeTotal,
    upcomingCount,
    upcomingTotal,
    upcomingExcluded,
    navigateMonth,
    handlePauseToggle,
    handleSkip,
    handleDelete,
    confirmDelete,
    handleEdit,
    handleSaveEdit,
    updateRecurring,
  };
}
