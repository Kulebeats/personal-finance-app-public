import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Plus, TrendingUp } from "lucide-react";
import type { QueryClient, UseQueryResult } from "@tanstack/react-query";
import { useSession } from "@/contexts/SessionContext";
import { grzKeys, useGrzBonds, useGrzTBills, type GrzBond } from "@/hooks/useGrzSecurities";
import { useFormat } from "@/hooks/use-format";
import { sumMoneyValues } from "@/lib/money";
import { captureOperationLifetime, subscribeOperationLifetimeRetirement } from "@/lib/operation-lifetime";
import type { HttpError } from "@/lib/queryClient";
import { AddGrzBondModal } from "./AddGrzBondModal";
import { AddGrzTBillModal } from "./AddGrzTBillModal";
import { BondScheduleDialog } from "./BondScheduleDialog";
import { GoalProjectionCalculator } from "./GoalProjectionCalculator";
import { InvestmentGoalsList } from "./InvestmentGoalsList";
import { BondLadder } from "./BondLadder";
import { GRZBondsTable } from "./GRZBondsTable";
import { GRZTBillsTable } from "./GRZTBillsTable";
import { GrzPolicyNotice } from "./GrzPolicyNotice";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

type ListKind = "bonds" | "tbills";
type ReadScope = { client?: QueryClient; key: string | null };

function cachedRows(kind: ListKind, payload: unknown): unknown[] | null {
  if (kind === "tbills") return Array.isArray(payload) ? payload : null;
  const items = payload && typeof payload === "object" && "items" in payload ? payload.items : undefined;
  return Array.isArray(items) ? items : null;
}

function isTransientListError(error: HttpError | null): boolean {
  if (["SESSION_CONTEXT_CHANGED", "UNAUTHORIZED", "UNAUTHENTICATED", "FORBIDDEN", "HOUSEHOLD_NOT_FOUND",
    "MFA_ENROLMENT_REQUIRED", "EMAIL_VERIFICATION_REQUIRED"].includes(error?.code ?? "")) return false;
  if (error?.status !== undefined) return error.status >= 500 && error.status < 600;
  // The list hooks can also throw TypeError while reading a malformed body.
  return error instanceof TypeError && /^(failed to fetch|fetch failed|load failed|network(?:error|\b))/i.test(error.message);
}

function useListRead<T>(kind: ListKind, query: UseQueryResult<T[]>, scope: ReadScope, unscoped: boolean) {
  const { client, key } = scope;
  const [initialScope] = useState(scope);
  const evidence = useMemo(() => {
    let accepted: unknown;
    let attached = false;
    return {
      read: () => accepted,
      subscribe(notify: () => void) {
        if (!client || !key) return () => {};
        const queryKey = grzKeys[kind]();
        const accept = (payload: unknown) => {
          accepted = cachedRows(kind, payload) ? payload : undefined;
          notify();
        };
        const unsubscribe = client.getQueryCache().subscribe(event => {
          const cachedKey = event.query.queryKey;
          if (cachedKey.length !== 2 || cachedKey[0] !== queryKey[0] || cachedKey[1] !== kind) return;
          if (event.type === "removed") accept(undefined);
          if (event.type !== "updated") return;
          const { action } = event;
          // Observe refusals even if another failure arrives before React renders.
          if (action.type === "success" && !action.manual) accept(event.query.state.data);
          if (action.type === "error" && !isTransientListError(action.error)) accept(undefined);
        });
        const state = client.getQueryState(queryKey);
        if (!attached && scope === initialScope && state?.status === "success") accept(state.data);
        attached = true;
        return unsubscribe;
      },
    };
  }, [client, key, kind, scope, initialScope]);

  const { data, isError, error } = query;
  const accepted = useSyncExternalStore(evidence.subscribe, evidence.read, () => undefined);
  const state = client?.getQueryState(grzKeys[kind]());
  const rows = key && accepted === state?.data ? cachedRows(kind, accepted) as T[] | null : null;
  const failed = state ? state.status === "error" : isError;
  return {
    current: failed ? null : unscoped && Array.isArray(data) ? data : rows,
    lastLoaded: failed && rows?.length && isTransientListError(state?.error ?? error) ? rows : null,
  };
}

function ListReadAlert({ list, lastLoaded, isFetching, onRetry }: {
  list: "government bonds" | "Treasury bills";
  lastLoaded: boolean;
  isFetching: boolean;
  onRetry: () => void;
}) {
  return (
    <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2">
      <p>Couldn't load {list}.{lastLoaded && " Last loaded rows are shown until the list refreshes."}</p>
      <Button type="button" variant="outline" size="sm" aria-label={`Retry ${list}`}
        disabled={isFetching} onClick={onRetry}>
        Retry
      </Button>
    </Alert>
  );
}

export function GRZSecurities({ initialSection = "bonds" }: { initialSection?: "bonds" | "goals" }) {
  const bondsQuery = useGrzBonds();
  const tbillsQuery = useGrzTBills();
  const { formatCurrency } = useFormat();
  const { status, lifetime } = useSession();
  const operation = lifetime?.operation;
  const client = lifetime?.client;
  const active = useSyncExternalStore(subscribeOperationLifetimeRetirement,
    () => !!operation?.active && operation === captureOperationLifetime(), () => false);
  const key = active && status?.state === "ready" && operation?.expectations?.subject === status.subject.id &&
    operation.expectations.household === status.household.id ? `${operation.id}:${status.household.role}` : null;
  const scope = useMemo(() => ({ client, key }), [client, key]);
  const [startedUnscoped] = useState(() => !status && !lifetime && !captureOperationLifetime());
  const unscoped = startedUnscoped && !status && !lifetime && !captureOperationLifetime();
  const { current: bonds, lastLoaded: lastBonds } = useListRead("bonds", bondsQuery, scope, unscoped);
  const { current: tbills, lastLoaded: lastTBills } = useListRead("tbills", tbillsQuery, scope, unscoped);

  const [openBondModal, setOpenBondModal] = useState(false);
  const [openTBillModal, setOpenTBillModal] = useState(false);
  const [selectedBondId, setSelectedBondId] = useState<string | null>(null);
  const [showSchedule, setShowSchedule] = useState(false);

  // TanStack can return to loading on retry after a first failure. Keep the
  // failed list's recovery controls and the working list mounted on that retry.
  const bondsLoading = !bonds && !bondsQuery.isError && bondsQuery.isLoading && !bondsQuery.isFetched;
  const tbillsLoading = !tbills && !tbillsQuery.isError && tbillsQuery.isLoading && !tbillsQuery.isFetched;
  const bondsUnavailable = !bonds && !bondsLoading;
  const tbillsUnavailable = !tbills && !tbillsLoading;

  useEffect(() => {
    if (bondsUnavailable) setShowSchedule(false);
  }, [bondsUnavailable]);

  const activeBonds = (bonds ?? []).filter(bond => bond.status === "active");
  const activeTBills = (tbills ?? []).filter(bill => bill.status === "active");
  // A-36: a bill awaiting receipt is still held, at face less the booked withholding.
  // Without its booked proceeds a due bill's value is unavailable, never zero.
  const dueTBills = (tbills ?? []).filter(bill => bill.status === "awaiting_receipt");
  const awaitingTBills = dueTBills.flatMap(bill => bill.maturityNetProceeds ? [bill.maturityNetProceeds] : []);
  const isTBillValueUnavailable = awaitingTBills.length < dueTBills.length;
  const totalBondValue = sumMoneyValues(activeBonds.map(bond => bond.faceValue));
  const totalTBillValue = sumMoneyValues([...activeTBills.map(bill => bill.faceValue), ...awaitingTBills]);
  const totalGrzValue = bonds && tbills && !isTBillValueUnavailable ? totalBondValue.plus(totalTBillValue) : null;
  const formatValue = (amount: ReturnType<typeof sumMoneyValues>) =>
    formatCurrency(amount.toFixed(2) as `${number}`, "ZMW");

  const handleViewSchedule = (bond: GrzBond) => {
    if (!bonds) return;
    setSelectedBondId(bond.id);
    setShowSchedule(true);
  };

  return (
    <div className="space-y-6">
      {(bondsLoading || tbillsLoading) && (
        <p role="status" className="text-sm text-muted-foreground">Loading GRZ Securities...</p>
      )}
      {bonds && <GrzPolicyNotice />}
      {bondsUnavailable && <ListReadAlert list="government bonds" lastLoaded={!!lastBonds}
        isFetching={bondsQuery.isFetching} onRetry={() => { void bondsQuery.refetch(); }} />}
      {tbillsUnavailable && <ListReadAlert list="Treasury bills" lastLoaded={!!lastTBills}
        isFetching={tbillsQuery.isFetching} onRetry={() => { void tbillsQuery.refetch(); }} />}

      {/* Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="bg-primary/5 border-primary/20">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              GRZ value held (ZMW)
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-primary">
              {totalGrzValue ? formatValue(totalGrzValue) : "Unavailable"}
            </div>
            <div className="text-xs text-muted-foreground mt-1">Face value; bills awaiting receipt at face less withholding</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Active bond face value (ZMW)
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {bonds ? formatValue(totalBondValue) : bondsLoading ? "Loading…" : "Unavailable"}
            </div>
            {bonds && <div className="flex items-center text-xs text-emerald-600 mt-1">
              <TrendingUp className="h-3 w-3 mr-1" />
              {activeBonds.length} Active Bonds
            </div>}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              T-bill value held (ZMW)
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {tbills && !isTBillValueUnavailable ? formatValue(totalTBillValue)
                : tbillsLoading ? "Loading…" : "Unavailable"}
            </div>
            {tbills && <div className="flex items-center text-xs text-emerald-600 mt-1">
              <TrendingUp className="h-3 w-3 mr-1" />
              {activeTBills.length} Active T-Bills{dueTBills.length > 0 && `, ${dueTBills.length} awaiting receipt`}
            </div>}
          </CardContent>
        </Card>
      </div>

      {/* Main Content */}
      <Tabs defaultValue={initialSection} className="w-full">
        <div className="flex items-center justify-between mb-4">
          <TabsList>
            <TabsTrigger value="bonds">Government Bonds</TabsTrigger>
            <TabsTrigger value="tbills">Treasury Bills</TabsTrigger>
            <TabsTrigger value="ladder">Payment Ladder</TabsTrigger>
            <TabsTrigger value="goals">Goals & Projection</TabsTrigger>
          </TabsList>
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  className="gap-2 bg-orange-600 hover:bg-orange-700 text-white"
                >
                  <Plus className="h-4 w-4" /> Add Security
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setOpenBondModal(true)}>
                  Government Bond
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setOpenTBillModal(true)}>
                  Treasury Bill
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <AddGrzBondModal
              open={openBondModal}
              onOpenChange={setOpenBondModal}
            />
            <AddGrzTBillModal
              open={openTBillModal}
              onOpenChange={setOpenTBillModal}
            />
          </div>
        </div>

        <TabsContent value="bonds" className="mt-4">
          {(bonds ?? lastBonds) && <fieldset disabled={!bonds} className="min-w-0">
            <GRZBondsTable bonds={bonds ?? lastBonds ?? undefined}
              formatCurrency={formatCurrency} onViewSchedule={bonds ? handleViewSchedule : undefined} />
          </fieldset>}
        </TabsContent>

        <TabsContent value="tbills">
          {(tbills ?? lastTBills) && <fieldset disabled={!tbills} className="min-w-0">
            <GRZTBillsTable tbills={tbills ?? lastTBills ?? undefined} formatCurrency={formatCurrency} />
          </fieldset>}
        </TabsContent>

        <TabsContent value="ladder" className="mt-4">
          {bonds && <BondLadder />}
        </TabsContent>

        <TabsContent value="goals" className="mt-4">
          <div className="grid gap-6 md:grid-cols-1">
            <GoalProjectionCalculator />
            <InvestmentGoalsList />
          </div>
        </TabsContent>
      </Tabs>

      {bonds && <BondScheduleDialog
        bond={bonds.find(bond => bond.id === selectedBondId) ?? null}
        open={showSchedule}
        onOpenChange={setShowSchedule}
      />}
    </div>
  );
}
