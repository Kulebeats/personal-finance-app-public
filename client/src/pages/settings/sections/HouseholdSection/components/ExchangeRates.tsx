import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { HouseholdRosterRetry } from "@/components/HouseholdRosterRetry";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { useHouseholdActionConfirmation } from "@/hooks/household-action-online";
import { useHouseholdMembers, useProfile } from "@/hooks/use-settings";
import { apiCall } from "@/lib/api";
import { useHouseholdCalendarToday } from "@/lib/calendarZone";
import { formatDisplayDate } from "@/lib/dates";
import { checkRateEntry, householdRates, type ListedRate } from "./exchangeRateEntry";
import { householdRatesKey, RATES_PATH, useSaveExchangeRate } from "./useSaveExchangeRate";

interface ExchangeRatesProps {
  householdCurrency: string;
  currencies: { code: string; name: string }[];
}

const period = ({ date, validThrough }: { date: string; validThrough: string }) => date === validThrough
  ? `on ${formatDisplayDate(date)}`
  : `from ${formatDisplayDate(date)} to ${formatDisplayDate(validThrough)}`;

/** R12.1 (NEW-13): the household's own exchange rates, used before the market rate on the days they cover. */
export function ExchangeRates({ householdCurrency, currencies }: Readonly<ExchangeRatesProps>) {
  const today = useHouseholdCalendarToday();
  const foreign = currencies.filter(({ code }) => code !== householdCurrency);
  const [fromCurrency, setFromCurrency] = useState(foreign[0].code);
  const [rate, setRate] = useState("");
  const [date, setDate] = useState(today);
  const [validThrough, setValidThrough] = useState(today);
  const [problem, setProblem] = useState<string | null>(null);

  const saved = useQuery({
    queryKey: householdRatesKey(householdCurrency),
    queryFn: async () => householdRates((await apiCall<{ data: ListedRate[] }>(
      `${RATES_PATH}?scope=household&to=${householdCurrency}`)).data),
  });
  const {
    data: members, isError: rosterError, isFetching: rosterFetching, refetch: retryRoster,
  } = useHouseholdMembers();
  const { data: profile } = useProfile();
  const role = members?.find(({ userId }) => userId === profile?.id)?.role;
  const canEdit = !rosterError && (role === "owner" || role === "admin");
  // A failed read leaves the last list behind: it no longer says which days are taken.
  const rates = saved.isError ? undefined : saved.data;
  const entry = { fromCurrency, toCurrency: householdCurrency, rate: rate.trim(), date, validThrough };
  // The confirmation is for exactly this rate. A lost connection, role or list withdraws it.
  const confirmation = useHouseholdActionConfirmation(canEdit && rates ? JSON.stringify(entry) : null);
  const { save, isPending } = useSaveExchangeRate(() => setRate(""));

  const review = (event: FormEvent) => {
    event.preventDefault();
    const found = checkRateEntry(entry, rates ?? []);
    setProblem(found);
    if (!found) confirmation.setOpen(true);
  };
  const confirm = () => {
    if (!confirmation.claim() || !rates) return;
    // The list may have been read again since the dialog opened.
    const found = checkRateEntry(entry, rates);
    setProblem(found);
    if (!found) save(entry);
  };

  return (
    <SettingsCard
      title="Exchange rates"
      description={`Your household's own rates into ${householdCurrency}. They replace the market rate on the days they cover.`}
    >
      {saved.isPending && <p className="text-sm text-muted-foreground">Loading saved rates…</p>}
      {saved.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          <span>Your saved rates could not be loaded.</span>
          <Button variant="outline" size="sm" disabled={saved.isFetching} onClick={() => void saved.refetch()}>Try again</Button>
        </div>
      )}
      {rates?.length === 0 && <p className="text-sm text-muted-foreground">No rates saved yet.</p>}
      {!!rates?.length && (
        <ul aria-label="Saved exchange rates" className="max-h-64 divide-y divide-border overflow-y-auto text-sm">
          {rates.map((row) => (
            <li key={row.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
              <span className="font-medium">1 {row.fromCurrency} = {row.rate} {row.toCurrency}</span>
              <span className="text-muted-foreground">{period(row)}</span>
            </li>
          ))}
        </ul>
      )}

      {rosterError && <HouseholdRosterRetry onRetry={retryRoster} isRetrying={rosterFetching} />}
      {role && !rosterError && !canEdit && <p className="mt-4 text-xs text-muted-foreground">Only owners and admins can add a rate.</p>}
      {canEdit && (
        <form onSubmit={review} noValidate className="mt-6 max-w-md space-y-4 border-t border-border pt-6">
          {/* Until the reply is in, the form shows the rate that was sent. */}
          <fieldset disabled={isPending} className="grid min-w-0 gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="rate-currency">Currency</Label>
              <Select value={fromCurrency} onValueChange={setFromCurrency} disabled={isPending}>
                <SelectTrigger id="rate-currency"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {foreign.map(({ code, name }) => <SelectItem key={code} value={code}>{name} ({code})</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="rate-value">1 {fromCurrency} in {householdCurrency}</Label>
              <Input id="rate-value" inputMode="decimal" autoComplete="off" value={rate} onChange={(e) => setRate(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="rate-from">First day</Label>
              <Input id="rate-from" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="rate-through">Last day</Label>
              <Input id="rate-through" type="date" value={validThrough} onChange={(e) => setValidThrough(e.target.value)} />
            </div>
          </fieldset>
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          {/* Saved days cannot be entered twice, so the list has to be known, and current, first. */}
          {!confirmation.online && <p role="status" className="text-sm text-muted-foreground">You're offline. Reconnect to add a rate.</p>}
          <Button type="submit" disabled={!confirmation.online || !rates || saved.isFetching || isPending}>{isPending ? "Saving…" : "Add rate"}</Button>
        </form>
      )}

      <AlertDialog open={confirmation.open} onOpenChange={confirmation.setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Save this exchange rate?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation.open && `1 ${entry.fromCurrency} = ${entry.rate} ${entry.toCurrency} ${period(entry)}. `}
              A saved rate can't be changed or removed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Go back</AlertDialogCancel>
            <AlertDialogAction onClick={confirm}>Save rate</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}
