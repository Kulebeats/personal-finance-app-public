import { useLayoutEffect, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { HouseholdActionOfflineError, useHouseholdActionMutation } from "@/hooks/household-action-online";
import { captureInvitationAuthority, InvitationAuthorityChangedError } from "@/hooks/invitation-authority";
import { investmentKeys } from "@/hooks/investments/keys";
import { toastActionError } from "@/lib/actionErrorToast";
import { apiCall, type ApiError } from "@/lib/api";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import type { HouseholdData } from "../types";
import { checkRateEntry, type HouseholdRate, type RateEntry } from "./exchangeRateEntry";

export const RATES_PATH = "/investments/fx-rates";
export const householdRatesKey = (currency: string) => [...investmentKeys.fxRates(), "household", currency];

class SavedRatesChangedError extends Error {}
class RateFormWithdrawnError extends Error {}

/** False once the household read is refused or shows another currency: the form for this rate is on its way out. */
function householdStillUses(client: QueryClient, currency: string) {
  const read = client.getQueryState<HouseholdData>(["householdGeneral"]);
  return !read || (read.status === "success" && read.data?.household?.currency === currency);
}

/** One confirmed rate, with what has to hold until the request leaves. */
function captureRateSave(client: QueryClient, entry: RateEntry, isOpen: () => boolean) {
  const operation = captureOperationLifetime();
  // The same rule as an invitation: still the owner or admin who confirmed it.
  const authority = captureInvitationAuthority(client, operation, null, true);
  return {
    entry, operation, sent: false,
    dispose: authority.dispose,
    assertCurrent() {
      if (!isOpen() || !householdStillUses(client, entry.toCurrency)) {
        throw new RateFormWithdrawnError("The household settings changed before the rate was sent");
      }
      authority.assertCurrent();
      const saved = client.getQueryState<HouseholdRate[]>(householdRatesKey(entry.toCurrency));
      if (saved?.status !== "success" || saved.isInvalidated || !saved.data || checkRateEntry(entry, saved.data)) {
        throw new SavedRatesChangedError("The saved rates changed before the rate was sent");
      }
    },
  };
}

type RateSave = ReturnType<typeof captureRateSave>;
type RateReply = { success?: boolean; data?: Partial<Omit<RateEntry, "date"> & { effectiveDate: string }> };

const DECIMAL = /^\d+(?:\.\d+)?$/;

/** The stored numeric keeps the typed scale, so 27.5 and 27.50 are the same rate. Compared as text: no digit is lost. */
function sameRate(left: string | undefined, right: string) {
  const plain = (value: string) => {
    const [whole, fraction = ""] = value.split(".");
    return `${whole.replace(/^0+(?=\d)/, "")}.${fraction.replace(/0+$/, "")}`;
  };
  return typeof left === "string" && DECIMAL.test(left) && plain(left) === plain(right);
}

function confirmsEntry({ success, data }: RateReply, entry: RateEntry) {
  return success === true && data?.fromCurrency === entry.fromCurrency && data.toCurrency === entry.toCurrency
    && data.effectiveDate === entry.date && data.validThrough === entry.validThrough && sameRate(data.rate, entry.rate);
}

function reportFailure(error: ApiError, { sent }: RateSave) {
  if (!sent || (error.status !== undefined && error.status < 500 && error.status !== 408)) {
    const guidance = error instanceof HouseholdActionOfflineError ? "The connection dropped. Reconnect, then add the rate again."
      : error instanceof InvitationAuthorityChangedError || error instanceof SavedRatesChangedError
        ? "Your access or the saved rates changed. Check them, then add the rate again."
        : error instanceof RateFormWithdrawnError
          ? "The household settings changed or were closed first. Open them, then add the rate again."
          : undefined;
    toastActionError("The exchange rate was not saved", error, guidance);
    return;
  }
  // Without the server's own refusal the rate may be stored, and a stored rate can't be removed.
  toast.error("We couldn't confirm whether the rate was saved", { description: "Check the saved rates before you add it again." });
}

/** Sends a confirmed rate once, and only while the connection, the member's role and the saved rates still allow it. */
export function useSaveExchangeRate(onSaved: () => void) {
  const queryClient = useQueryClient();
  const isOpen = useRef(false);
  useLayoutEffect(() => {
    isOpen.current = true;
    return () => { isOpen.current = false; };
  }, []);
  const { mutateAsync, isPending } = useHouseholdActionMutation<void, RateSave>({
    meta: { suppressErrorToast: true },
    mutationFn: async (save, admission) => {
      const beforeSend = (phase: "send" | "refused") => {
        save.sent = false;
        admission.assertBeforeSend();
        save.assertCurrent();
        save.sent = phase === "send";
      };
      save.assertCurrent();
      const reply = await apiCall<RateReply>(
        RATES_PATH, { method: "POST", body: JSON.stringify(save.entry) }, true, false, save.operation, beforeSend,
      );
      if (!reply || !confirmsEntry(reply, save.entry)) throw new Error("The reply does not confirm this exchange rate");
    },
    onSuccess: () => {
      onSaved();
      toast.success("Exchange rate saved");
    },
    onError: reportFailure,
    // Any converted figure on any screen may use the new rate.
    onSettled: () => { void queryClient.invalidateQueries(); },
  });
  const save = (entry: RateEntry) => {
    const attempt = captureRateSave(queryClient, entry, () => isOpen.current);
    void mutateAsync(attempt).catch(() => { /* reportFailure has told the member. */ }).finally(attempt.dispose);
  };
  return { save, isPending };
}
