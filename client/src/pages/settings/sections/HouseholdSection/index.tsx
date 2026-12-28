import { Suspense, useCallback, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/features/settings/components/ErrorBoundary";
import { LoadingSection } from "@/features/settings/components/LoadingSection";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { captureOperationLifetime, subscribeOperationLifetimeRetirement } from "@/lib/operation-lifetime";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { CreateHouseholdForm } from "./components/CreateHouseholdForm";
import { EditHouseholdForm } from "./components/EditHouseholdForm";
import { BudgetRolloverSetting } from "./components/BudgetRolloverSetting";
import { ExchangeRates } from "./components/ExchangeRates";
import { fetchHouseholdGeneral, householdGeneralAuthorityWithheld, isHouseholdMissing } from "./household-general";
import type { HouseholdData } from "./types";

const generalKey = ["householdGeneral"] as const;

type ReadPhase = "idle" | "paused" | "resuming" | "invalidated" | "refreshing";

function useHouseholdReadPhase(client: QueryClient) {
  const wasPaused = useRef(false);
  const subscribe = useCallback((notify: () => void) => {
    const observe = () => {
      const status = client.getQueryState(generalKey)?.fetchStatus;
      if (status === "paused") wasPaused.current = true;
      else if (status !== "fetching") wasPaused.current = false;
    };
    observe();
    return client.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey.length !== 1 || query.queryKey[0] !== generalKey[0]) return;
      // Observe pauses even if reconnect and the resumed fetch occur in one React batch.
      observe();
      notify();
    });
  }, [client]);
  const snapshot = (): ReadPhase => {
    const state = client.getQueryState(generalKey);
    if (state?.fetchStatus === "paused") return "paused";
    if (state?.fetchStatus === "fetching" && wasPaused.current) return "resuming";
    if (state?.isInvalidated) return "invalidated";
    if (state?.fetchStatus === "fetching") return "refreshing";
    return "idle";
  };
  return useSyncExternalStore(subscribe, snapshot, () => "idle");
}

const months = [
  { value: 1, label: "January" },
  { value: 2, label: "February" },
  { value: 3, label: "March" },
  { value: 4, label: "April" },
  { value: 5, label: "May" },
  { value: 6, label: "June" },
  { value: 7, label: "July" },
  { value: 8, label: "August" },
  { value: 9, label: "September" },
  { value: 10, label: "October" },
  { value: 11, label: "November" },
  { value: 12, label: "December" },
];

const currencies = [
  { code: "ZMW", name: "Zambian Kwacha", symbol: "K" },
  { code: "USD", name: "US Dollar", symbol: "$" },
  { code: "EUR", name: "Euro", symbol: "€" },
  { code: "GBP", name: "British Pound", symbol: "£" },
  { code: "ZAR", name: "South African Rand", symbol: "R" },
  { code: "KES", name: "Kenyan Shilling", symbol: "KSh" },
  { code: "NGN", name: "Nigerian Naira", symbol: "₦" },
  { code: "TZS", name: "Tanzanian Shilling", symbol: "TSh" },
  { code: "UGX", name: "Ugandan Shilling", symbol: "USh" },
  { code: "BWP", name: "Botswana Pula", symbol: "P" },
];

export default function HouseholdSection() {
  const queryClient = useQueryClient();
  const [operation] = useState(captureOperationLifetime);
  const isCurrent = () => operation === captureOperationLifetime() && operation?.active !== false;
  const active = useSyncExternalStore(subscribeOperationLifetimeRetirement, isCurrent, isCurrent);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const query = useQuery({
    queryKey: generalKey,
    queryFn: ({ client, signal }) => fetchHouseholdGeneral(signal, operation, client.getQueryState(generalKey)?.error),
    enabled: active,
    retry: false,
  });
  const readPhase = useHouseholdReadPhase(queryClient);
  const cache = queryClient.getQueryState<HouseholdData>(generalKey);
  const readError = cache?.error ?? query.error;
  const readFailed = cache?.status === "error" || query.isError;

  const expectedId = operation?.expectations?.household;
  const wrongHousehold = !!query.data && (!query.data.household ||
    (expectedId !== undefined && query.data.household.id !== expectedId));
  const data = active && !wrongHousehold && !householdGeneralAuthorityWithheld(readError) ? query.data : undefined;
  const paused = readPhase === "paused";
  const checking = readPhase === "resuming";
  const showActions = !!data && !readFailed && !paused && !checking && cache?.data === data;
  const currentHousehold = cache?.data?.household;
  const exchangeCurrency = data && !readFailed && (readPhase === "idle" || readPhase === "refreshing") &&
    cache?.status === "success" && currentHousehold?.id === data.household.id &&
    currentHousehold?.currency === data.household.currency ? data.household.currency : undefined;
  const canCreate = active && online && !paused && !query.data && !expectedId && isHouseholdMissing(readError);

  let feedback;
  if (!active) {
    feedback = <p role="status">Household settings are unavailable for this session.</p>;
  } else if (canCreate) {
    feedback = <CreateHouseholdForm currencies={currencies}
      onSuccess={() => queryClient.invalidateQueries({ queryKey: generalKey, exact: true })} />;
  } else if (readFailed || wrongHousehold) {
    feedback = (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-destructive">Household settings could not be loaded.</p>
        <Button type="button" variant="outline" size="sm" disabled={!online || query.fetchStatus !== "idle"}
          onClick={() => { void query.refetch({ cancelRefetch: false }); }}>
          Retry loading household settings
        </Button>
      </div>
    );
  } else if (paused || (!data && !online)) {
    feedback = <p role="status">Connect to the internet to load household settings.</p>;
  } else if (!data || checking) {
    feedback = <p role="status">Loading household settings…</p>;
  }

  return (
    <ErrorBoundary sectionName="Household">
      <Suspense fallback={<LoadingSection variant="form" />}>
        <div className="space-y-6">
          <SettingsCard
            title="Household Settings"
            description="Manage your household name, currency, and fiscal year"
          >
            {feedback}
            {data && (
              <div key={data.household.id} hidden={!showActions}>
                <EditHouseholdForm
                  data={data}
                  currencies={currencies}
                  months={months}
                />
              </div>
            )}
            {showActions && <BudgetRolloverSetting />}
          </SettingsCard>
          {exchangeCurrency && (
            <ExchangeRates
              key={exchangeCurrency}
              householdCurrency={exchangeCurrency}
              currencies={currencies}
            />
          )}
        </div>
      </Suspense>
    </ErrorBoundary>
  );
}
