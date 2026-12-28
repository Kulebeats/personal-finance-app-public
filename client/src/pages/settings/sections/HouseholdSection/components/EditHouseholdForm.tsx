import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Loader2, Home, DollarSign, Calendar } from "lucide-react";
import { HouseholdRosterRetry } from "@/components/HouseholdRosterRetry";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import type { HouseholdData } from "../types";
import type { ApiError } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { StaleOperationError } from "@/lib/operation-lifetime";
import { HouseholdActionOfflineError, isHouseholdActionOnline } from "@/hooks/household-action-online";
import {
  HouseholdGeneralChanged, UnconfirmedHouseholdGeneral, useHouseholdGeneralSave,
  type GeneralHousehold, type HouseholdGeneralPatch,
} from "./useHouseholdGeneralSave";

export { updateHouseholdGeneral } from "./useHouseholdGeneralSave";

interface EditHouseholdFormProps {
  data: HouseholdData;
  currencies: { code: string; name: string; symbol: string }[];
  months: { value: number; label: string }[];
}

type Field = keyof HouseholdGeneralPatch;
type Draft = { patch: HouseholdGeneralPatch; base: Partial<Pick<GeneralHousehold, Field>> };
const emptyDraft: Draft = { patch: {}, base: {} };
const fieldsOf = (patch: HouseholdGeneralPatch) => Object.keys(patch) as Field[];

function displayedValue(household: GeneralHousehold, field: Field) {
  return field === "fiscalYearStartMonth" ? household.fiscalYearStartMonth ?? 1 : household[field];
}

function dropFields(draft: Draft, fields: Field[]): Draft {
  if (!fields.length) return draft;
  const patch = { ...draft.patch };
  const base = { ...draft.base };
  for (const field of fields) { delete patch[field]; delete base[field]; }
  return { patch, base };
}

export function EditHouseholdForm(props: EditHouseholdFormProps) {
  return <HouseholdEditor key={props.data.household.id} {...props} />;
}

function HouseholdEditor({ data, currencies, months }: EditHouseholdFormProps) {
  const { household } = data;
  const controls = useHouseholdGeneralSave(household.id);
  const [draft, setDraft] = useState(emptyDraft);
  const [problem, setProblem] = useState<string | null>(null);
  const [currencyLocked, setCurrencyLocked] = useState(false);
  const fields = fieldsOf(draft.patch).filter(field => draft.patch[field] !== displayedValue(household, field));
  const conflicts = fields.filter(field => draft.base[field] !== household[field]);
  const locked = !controls.canEdit || controls.pending;
  const name = draft.patch.name ?? household.name;
  const currency = draft.patch.currency ?? household.currency;
  const savedCurrencyOutsideOptions = !currencies.some(item => item.code === household.currency);
  const invalidName = draft.patch.name !== undefined && !name.trim();

  useEffect(() => {
    setDraft(current => dropFields(current,
      fieldsOf(current.patch).filter(field => current.patch[field] === displayedValue(household, field))));
  }, [household]);

  function edit<K extends Field>(field: K, value: NonNullable<HouseholdGeneralPatch[K]>) {
    if (locked) return;
    setProblem(null);
    if (field === "currency") setCurrencyLocked(false);
    setDraft(current => {
      const shown = displayedValue(household, field);
      if (value === shown) return dropFields(current, [field]);
      const started = current.patch[field] !== undefined && current.patch[field] !== shown;
      return {
        patch: { ...current.patch, [field]: value },
        base: { ...current.base, [field]: started ? current.base[field] : household[field] },
      };
    });
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (locked || !controls.ready || !isHouseholdActionOnline() || !fields.length || conflicts.length || invalidName) return;
    const patch = Object.fromEntries(fields.map(field => [field, draft.patch[field]])) as HouseholdGeneralPatch;
    setProblem(null);
    try {
      if (await controls.save(household, patch)) {
        setDraft(emptyDraft);
        setCurrencyLocked(false);
        toast.success("Household settings updated");
      }
    } catch (error) {
      if (error instanceof StaleOperationError) return;
      if ((error as ApiError | null)?.code === "LEDGER_NOT_EMPTY") {
        setCurrencyLocked(true);
        setDraft(current => dropFields(current, ["currency"]));
      } else if (error instanceof HouseholdActionOfflineError) {
        setProblem("The connection changed before saving. Reconnect and submit again.");
      } else if (error instanceof HouseholdGeneralChanged || error instanceof UnconfirmedHouseholdGeneral) {
        setProblem(error.message);
      } else {
        setProblem(userErrorMessage(error, "Household settings could not be saved. Please try again."));
      }
    }
  };

  return (
    <form onSubmit={event => { void handleSubmit(event); }} className="space-y-6">
      {controls.profile.isError && <div className="space-y-1">
        <p role="status">Your profile could not be loaded.</p>
        <Button type="button" variant="outline" size="sm"
          disabled={!controls.online || controls.profile.fetchStatus !== "idle"}
          onClick={() => { if (isHouseholdActionOnline()) void controls.profile.refetch({ cancelRefetch: false }); }}>
          Retry loading your profile
        </Button>
      </div>}
      {controls.roster.isError && <HouseholdRosterRetry onRetry={controls.roster.refetch}
        isRetrying={!controls.online || controls.roster.fetchStatus !== "idle"} />}
      {!controls.canEdit && !controls.profile.isError && !controls.roster.isError && (
        <p role="status">{controls.roleKnown ? "Only owners and admins can update household settings."
          : "Household permissions could not be verified."}</p>
      )}
      {!controls.online && <p role="status">You’re offline. Reconnect to update household settings.</p>}
      {controls.online && !controls.ready && (
        <p role="status">Check the saved household settings before updating them.</p>
      )}
      {conflicts.length > 0 && <div className="space-y-2">
        <p role="alert">Some settings you edited changed. Use the latest values for those fields before saving.</p>
        <Button type="button" variant="outline" disabled={controls.pending} onClick={() => {
          setDraft(current => dropFields(current, conflicts));
          setProblem(null);
        }}>Use latest values</Button>
      </div>}
      {problem && <p role="alert">{problem}</p>}
      {/* Household Name */}
      <div className="space-y-2">
        <Label htmlFor="household-name" className="flex items-center gap-2">
          <Home className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
          Household Name
        </Label>
        <Input
          id="household-name"
          value={name}
          onChange={e => edit("name", e.target.value)}
          disabled={locked}
          aria-invalid={invalidName || undefined}
          required
          maxLength={255}
          placeholder="Enter household name"
          className="max-w-md"
        />
        <p className="text-xs text-muted-foreground">
          A friendly name to identify your household
        </p>
        {invalidName && <p role="alert">Enter a household name.</p>}
      </div>

      {/* Currency */}
      <div className="space-y-2">
        <Label htmlFor="currency" className="flex items-center gap-2">
          <DollarSign
            className="w-4 h-4 text-muted-foreground"
            aria-hidden="true"
          />
          Primary Currency
        </Label>
        <Select value={currency} disabled={locked}
          onValueChange={value => edit("currency", value)}>
          <SelectTrigger
            id="currency"
            className="max-w-md"
            aria-label="Select primary currency"
          >
            <SelectValue placeholder="Select currency" />
          </SelectTrigger>
          <SelectContent>
            {savedCurrencyOutsideOptions && <SelectItem value={household.currency}>{household.currency}</SelectItem>}
            {currencies.map((c) => (
              <SelectItem key={c.code} value={c.code}>
                <span className="flex items-center gap-2">
                  <span className="font-mono text-muted-foreground">
                    {c.symbol}
                  </span>
                  <span>{c.name}</span>
                  <span className="text-muted-foreground">({c.code})</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          Used for all transactions and reports
        </p>
        {currencyLocked && (
          <Alert variant="destructive" className="max-w-md">
            <AlertDescription>
              The household currency cannot be changed after transactions have been recorded.
            </AlertDescription>
          </Alert>
        )}
      </div>

      {/* Fiscal Year Start */}
      <div className="space-y-2">
        <Label htmlFor="fiscal-month" className="flex items-center gap-2">
          <Calendar
            className="w-4 h-4 text-muted-foreground"
            aria-hidden="true"
          />
          Fiscal Year Start
        </Label>
        <Select
          value={String(draft.patch.fiscalYearStartMonth ?? household.fiscalYearStartMonth ?? 1)}
          disabled={locked}
          onValueChange={value => edit("fiscalYearStartMonth", Number(value))}
        >
          <SelectTrigger
            id="fiscal-month"
            className="max-w-md"
            aria-label="Select fiscal year start month"
          >
            <SelectValue placeholder="Select month" />
          </SelectTrigger>
          <SelectContent>
            {months.map((m) => (
              <SelectItem key={m.value} value={String(m.value)}>
                {m.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          When your financial year begins (affects yearly reports and budgets)
        </p>
      </div>

      {/* Submit Button */}
      <Button
        type="submit"
        disabled={locked || !controls.online || !controls.ready || !fields.length || conflicts.length > 0 || invalidName}
        className="bg-rose-500 hover:bg-rose-600"
        aria-busy={controls.pending}
      >
        {controls.pending ? (
          <>
            <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
            Updating...
          </>
        ) : (
          "Update Household"
        )}
      </Button>
    </form>
  );
}
