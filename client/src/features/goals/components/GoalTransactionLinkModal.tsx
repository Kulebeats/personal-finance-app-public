import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useFormatters } from "@/contexts/SettingsContext";
import { transactionKeys, useTransactions } from "@/hooks/useTransactions";
import { goalKeys, useLinkTransaction, type Goal } from "@/hooks/useGoals";
import { useToast } from "@/hooks/use-toast";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import {
  formatDate,
  parseAmount,
  type LinkDraft,
  type LinkType,
} from "./GoalTransactionLinkTypes";
import {
  GoalTransactionLinkList,
  type GoalLinkTransaction,
} from "./GoalTransactionLinkList";

const candidateFilters = { limit: 50 };

export function GoalTransactionLinkModal({
  open,
  onClose,
  goal,
  linkedIds,
  refreshNotice,
  canSubmit,
}: {
  open: boolean;
  onClose: () => void;
  goal: Goal | null;
  linkedIds: ReadonlySet<string> | undefined;
  refreshNotice?: ReactNode;
  canSubmit: boolean;
}) {
  const { formatCurrency, currency: defaultCurrency } = useFormatters();
  const { toast } = useToast();
  const client = useQueryClient();
  const candidateRead = useTransactions(candidateFilters, { enabled: open });
  const candidateRows = candidateRead.data?.transactions;
  const candidates = candidateRead.isSuccess && Array.isArray(candidateRows) ? candidateRows : undefined;
  const linkTransaction = useLinkTransaction(goal?.id ?? "");
  // The parent mounts a new chooser for each open action. In-flight writes
  // still settle in the mutation hook if that chooser closes.
  const [operation] = useState(captureOperationLifetime);
  const submitting = useRef(false);
  const isCurrentSession = () => operation?.active === true && captureOperationLifetime() === operation;

  const [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState<Record<string, LinkDraft>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkLinking, setBulkLinking] = useState(false);

  useEffect(() => {
    if (!open) {
      setSearch("");
      setDrafts({});
      setSelectedIds(new Set());
      setBulkLinking(false);
    }
  }, [open]);

  const transactions = useMemo<GoalLinkTransaction[]>(() => {
    if (!linkedIds || !candidates) return [];
    return candidates.filter((transaction) => {
      if (linkedIds.has(transaction.id)) return false;
      if (transaction.type === "transfer") return false;
      if (search.trim().length === 0) return true;
      return transaction.name.toLowerCase().includes(search.toLowerCase());
    });
  }, [candidates, linkedIds, search]);

  const selectedUnlinkedIds = useMemo(
    () => new Set(linkedIds ? [...selectedIds].filter((id) => !linkedIds.has(id)) : []),
    [selectedIds, linkedIds],
  );

  const updateDraft = (id: string, patch: Partial<LinkDraft>) => {
    setDrafts((prev) => {
      const current = prev[id] ?? {
        linkType: "contribution" as LinkType,
        amount: "",
      };
      return { ...prev, [id]: { ...current, ...patch } };
    });
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const isContributionGoal =
    goal?.type === "save_up" ||
    (goal?.type === "investment" && goal.progressSource === "contributions");
  const allowSpending = goal?.type === "save_up";
  const canWrite = open && isContributionGoal && !!linkedIds && canSubmit && isCurrentSession() &&
    !!candidates && candidateRead.fetchStatus === "idle" && !bulkLinking && !linkTransaction.isPending;

  const renderedReads = canWrite && goal ? [
    goalKeys.detail(goal.id),
    goalKeys.assignments(goal.id),
    goalKeys.transactions(goal.id),
    transactionKeys.list(candidateFilters),
  ].map((key) => ({ key, data: client.getQueryData(key) })) : [];

  const canStartWrite = () => {
    if (!canWrite || submitting.current || !isCurrentSession()) return false;
    // Reject invalidation or a replacement response before React shows it.
    return renderedReads.every(({ key, data }) => {
      const read = client.getQueryState(key);
      return read?.status === "success" && read.fetchStatus === "idle" &&
        !read.isInvalidated && read.data === data;
    });
  };

  const getDefaultLinkType = (type: string): LinkType => {
    if (!allowSpending) return "contribution";
    return type === "expense" ? "spending" : "contribution";
  };

  const canLink = (transactionType: string, linkType: LinkType) => {
    if (linkType === "spending" && !goal?.spendingReducesProgress) return false;
    if (linkType === "spending" && transactionType !== "expense") return false;
    if (!allowSpending && linkType === "spending") return false;
    return true;
  };

  const handleBulkLink = async () => {
    if (!canStartWrite() || selectedUnlinkedIds.size === 0) return;
    const selected = transactions.filter((transaction) => selectedUnlinkedIds.has(transaction.id));
    if (selected.length === 0) return;
    submitting.current = true;
    setBulkLinking(true);

    const results = await Promise.allSettled(
      selected.map(async (transaction) => {
        const transactionAmount = Math.abs(parseAmount(transaction.amount));
        const draft = drafts[transaction.id] ?? {
          linkType: getDefaultLinkType(transaction.type),
          amount: "",
        };
        const amountValue = draft.amount || transactionAmount.toFixed(2);

        if (!canLink(transaction.type, draft.linkType)) {
          throw new Error("Transaction cannot be linked with selected type.");
        }

        const currency =
          transaction.currency || goal?.currency || defaultCurrency || "ZMW";
        await linkTransaction.mutateAsync({
          transactionId: transaction.id,
          linkType: draft.linkType,
          amount: { amount: amountValue, currency },
        });
      })
    );

    submitting.current = false;
    if (!isCurrentSession()) return;

    const successCount = results.filter((result) => result.status === "fulfilled")
      .length;
    const failedCount = results.length - successCount;

    if (successCount > 0) {
      toast({
        title: "Transactions linked",
        description: `${successCount} transaction${
          successCount === 1 ? "" : "s"
        } linked to ${goal?.name ?? "goal"}.`,
      });
    }

    if (failedCount > 0) {
      toast({
        title: "Some links failed",
        description: `${failedCount} transaction${
          failedCount === 1 ? "" : "s"
        } could not be linked.`,
        variant: "destructive",
      });
    }

    setSelectedIds(new Set());
    setBulkLinking(false);
  };

  const handleLinkTransaction = async (
    transaction: GoalLinkTransaction,
    linkType: LinkType,
    amountValue: string
  ) => {
    if (!canStartWrite() || linkedIds?.has(transaction.id) || !canLink(transaction.type, linkType)) return;
    submitting.current = true;
    const currency =
      transaction.currency || goal?.currency || defaultCurrency || "ZMW";
    try {
      await linkTransaction.mutateAsync({
        transactionId: transaction.id,
        linkType,
        amount: { amount: amountValue, currency },
      });
    } catch {
      // The mutation hook owns failure feedback.
    } finally {
      submitting.current = false;
    }
  };

  const candidateNotice = candidateRead.isLoading ? (
    <p role="status" className="text-sm text-muted-foreground">Loading transactions...</p>
  ) : candidateRead.isError || (candidateRead.isSuccess && !candidates) ? (
    <div className="space-y-2">
      <p role="alert" className="text-sm text-muted-foreground">Unable to verify transactions available to link.</p>
      <Button type="button" variant="outline" size="sm" onClick={() => { void candidateRead.refetch(); }}>Try again</Button>
    </div>
  ) : linkedIds && transactions.length === 0 ? (
    <p className="text-sm text-muted-foreground">No transactions available to link.</p>
  ) : null;

  return (
    <Dialog open={open} onOpenChange={(value) => (!value ? onClose() : null)}>
      <DialogContent aria-describedby={undefined} className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Link a transaction</DialogTitle>
        </DialogHeader>

        {refreshNotice}

        {!goal || !isContributionGoal ? (
          <p className="text-sm text-muted-foreground">
            Transaction linking is only available for Save Up goals and
            contribution-tracked investment goals.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-2">
              <Label htmlFor="transaction-search">Search transactions</Label>
              <Input
                id="transaction-search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by name"
              />
            </div>

            <GoalTransactionLinkList
              transactions={transactions}
              selectedIds={selectedUnlinkedIds}
              onToggleSelected={toggleSelected}
              drafts={drafts}
              updateDraft={updateDraft}
              getDefaultLinkType={getDefaultLinkType}
              allowSpending={allowSpending}
              canLink={canLink}
              formatDate={formatDate}
              formatCurrency={formatCurrency}
              onLinkTransaction={handleLinkTransaction}
              onBulkLink={handleBulkLink}
              isBulkLinking={bulkLinking}
              canSubmit={canWrite}
              notice={candidateNotice}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
