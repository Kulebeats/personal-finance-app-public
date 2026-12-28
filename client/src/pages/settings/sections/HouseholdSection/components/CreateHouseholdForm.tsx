import { useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Home } from "lucide-react";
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
import type { HouseholdData } from "../types";
import { readHouseholdGeneral } from "../household-general";
import { apiCall, type ApiError } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { invalidateSession } from "@/lib/session";
import {
  HouseholdActionOfflineError, isHouseholdActionOnline, subscribeHouseholdConnectivity, useHouseholdActionMutation,
} from "@/hooks/household-action-online";

type CreateHouseholdData = { name: string; currency: string };
type CreateAttempt = { data: CreateHouseholdData; operation: OperationLifetime; sent: boolean };
type BeforeSend = Parameters<typeof apiCall>[5];

const creation = { mutationKey: ["household", "create"], exact: true } as const;
const unconfirmed = "Could not confirm household creation. Check your current household before trying again.";
const nameLimit = 255;

function isCurrentPersonalOperation(operation: OperationLifetime | null): operation is OperationLifetime {
  return !!operation?.active && operation === captureOperationLifetime() &&
    !!operation.expectations?.subject && !operation.expectations.household;
}

function postHousehold(data: CreateHouseholdData, operation = captureOperationLifetime(), beforeSend?: BeforeSend) {
  return apiCall<{ success: boolean; data: HouseholdData }>(
    "/household", { method: "POST", body: JSON.stringify(data) }, true, false, operation, beforeSend,
  );
}

// Exported for tests: goes through apiCall so the POST carries x-csrf-token
// (raw fetch 403s in a real browser session).
export async function createHousehold(data: CreateHouseholdData): Promise<HouseholdData> {
  return (await postHousehold(data)).data;
}

interface CreateHouseholdFormProps {
  currencies: { code: string; name: string; symbol: string }[];
  onSuccess?: () => void;
}

export function CreateHouseholdForm({
  currencies,
  onSuccess,
}: CreateHouseholdFormProps) {
  const client = useQueryClient();
  const operation = useRef(captureOperationLifetime()).current;
  const mounted = useRef(false);
  const submitting = useRef(false);
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState("ZMW");
  const [problem, setProblem] = useState<string | null>(null);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const pending = useIsMutating(creation) > 0;
  const trimmedName = name.trim();
  const tooLong = trimmedName.length > nameLimit;
  const canCreate = isCurrentPersonalOperation(operation);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const createMutation = useHouseholdActionMutation({
    mutationKey: creation.mutationKey,
    meta: { suppressErrorToast: true },
    mutationFn: async (attempt: CreateAttempt, admission) => {
      const assertBeforeSend = () => {
        admission.assertBeforeSend();
        if (!mounted.current || !isCurrentPersonalOperation(attempt.operation)) throw new StaleOperationError();
      };
      assertBeforeSend();
      const reply = await postHousehold(attempt.data, attempt.operation, phase => {
        if (phase === "refused") attempt.sent = false;
        assertBeforeSend();
        if (phase === "send") attempt.sent = true;
      });
      const { household } = readHouseholdGeneral(reply);
      if (household.name !== attempt.data.name || household.currency !== attempt.data.currency) {
        throw new Error(unconfirmed);
      }
    },
  });

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!isCurrentPersonalOperation(operation) || !mounted.current || !isHouseholdActionOnline() ||
        submitting.current || client.isMutating(creation) > 0 || !trimmedName || tooLong) return;

    const attempt = { operation, data: { name: trimmedName, currency }, sent: false };
    submitting.current = true;
    setProblem(null);
    try {
      await createMutation.mutateAsync(attempt);
    } catch (error) {
      if (!isCurrentPersonalOperation(operation) || error instanceof StaleOperationError) return;
      const status = (error as ApiError | null)?.status;
      if (attempt.sent && (status === undefined || status === 408 || status === 409 || status >= 500)) {
        // A create can commit before its reply fails. Retire the old form and recheck the signed session.
        invalidateSession(unconfirmed);
      } else if (mounted.current) {
        setProblem(error instanceof HouseholdActionOfflineError
          ? "The connection changed before creation. Reconnect and choose Create Household again."
          : userErrorMessage(error, "Household creation failed. Please try again."));
      }
      return;
    } finally {
      submitting.current = false;
    }

    if (!isCurrentPersonalOperation(operation)) return;
    if (mounted.current) {
      toast.success("Household created successfully!");
      onSuccess?.();
    }
    if (isCurrentPersonalOperation(operation)) invalidateSession();
  };

  return (
    <form onSubmit={event => { void handleSubmit(event); }} className="space-y-6">
      <div className="text-center pb-4">
        <Home className="w-12 h-12 mx-auto text-rose-500 mb-4" aria-hidden="true" />
        <h3 className="font-semibold text-lg mb-2">Create Your Household</h3>
        <p className="text-sm text-muted-foreground">
          Set up your household to start tracking your finances
        </p>
      </div>

      {!online && <p role="status">You’re offline. Reconnect to create your household.</p>}
      {problem && <p role="alert">{problem}</p>}

      <div className="space-y-2">
        <Label htmlFor="new-household-name">Household Name</Label>
        <Input
          id="new-household-name"
          value={name}
          onChange={event => setName(event.target.value)}
          placeholder="e.g., The Smith Family"
          className="max-w-md"
          disabled={pending || !canCreate}
          aria-invalid={tooLong || undefined}
          aria-describedby={tooLong ? "new-household-name-error" : undefined}
        />
        {tooLong && <p id="new-household-name-error">Household names can be up to {nameLimit} characters.</p>}
      </div>

      <div className="space-y-2">
        <Label htmlFor="new-currency">Primary Currency</Label>
        <Select value={currency} onValueChange={setCurrency} disabled={pending || !canCreate}>
          <SelectTrigger id="new-currency" className="max-w-md" aria-label="Select primary currency">
            <SelectValue placeholder="Select currency" />
          </SelectTrigger>
          <SelectContent>
            {currencies.map((c) => (
              <SelectItem key={c.code} value={c.code}>
                <span className="flex items-center gap-2">
                  <span className="font-mono text-muted-foreground">
                    {c.symbol}
                  </span>
                  <span>{c.name}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <Button
        type="submit"
        disabled={!online || !canCreate || pending || !trimmedName || tooLong}
        className="bg-rose-500 hover:bg-rose-600"
        aria-busy={pending}
      >
        {pending ? (
          <>
            <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
            Creating...
          </>
        ) : (
          "Create Household"
        )}
      </Button>
    </form>
  );
}
