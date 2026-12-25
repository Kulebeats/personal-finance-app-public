import { useState, type SetStateAction } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useFormatters } from "@/contexts/SettingsContext";

import { GoalEditModal } from "./GoalEditModal";
import { GoalContributionModal } from "./GoalContributionModal";
import { GoalTransactionLinkModal } from "./GoalTransactionLinkModal";
import { GoalTransferModal } from "./GoalTransferModal";
import { GoalDetailTabs } from "./GoalDetailTabs";
import { GoalDependentRead } from "./detail/GoalDependentRead";
import { useGoalDetailData, useGoalDetailState } from "./detail";

interface GoalDetailModalProps {
  goalId: string;
  open: boolean;
  onClose: () => void;
}

type GoalAction = "transfer" | "edit" | "link" | "contribution";

interface OpenGoalAction {
  name: GoalAction;
}

interface GoalInteraction {
  goalId: string;
  action: OpenGoalAction | null;
  discarded: boolean;
}

export function GoalDetailModal({ goalId, open, onClose }: GoalDetailModalProps) {
  const data = useGoalDetailData({ goalId, open });
  const [interaction, setInteraction] = useState<GoalInteraction>({ goalId, action: null, discarded: false });

  // Retire the action before rendering a different goal or after access is refused.
  if (interaction.goalId !== goalId ||
      (!open && (interaction.action !== null || interaction.discarded)) ||
      (data.isAccessDenied && interaction.action !== null)) {
    setInteraction({ goalId, action: null, discarded: open && interaction.action !== null });
  }

  return (
    <GoalDetailDialog
      key={goalId}
      goalId={goalId}
      open={open}
      onClose={onClose}
      data={data}
      action={interaction.action}
      discarded={interaction.discarded}
      openAction={(name) => setInteraction(current => current.goalId === goalId
        ? { goalId, action: { name }, discarded: false }
        : current)}
      closeAction={(action) => setInteraction(current => current.action === action
        ? { ...current, action: null }
        : current)}
    />
  );
}

interface GoalDetailDialogProps extends GoalDetailModalProps {
  data: ReturnType<typeof useGoalDetailData>;
  action: OpenGoalAction | null;
  discarded: boolean;
  openAction: (name: GoalAction) => void;
  closeAction: (action: OpenGoalAction) => void;
}

function GoalDetailDialog({
  goalId,
  open,
  onClose,
  data,
  action,
  discarded,
  openAction,
  closeAction,
}: GoalDetailDialogProps) {
  const { formatCurrency } = useFormatters();
  const state = useGoalDetailState(data);
  // Every amount in this dialog is in the goal's own currency.
  const formatGoalCurrency = (amount: number, currency = data.goal?.currency) => formatCurrency(amount, currency);
  // The tabs unmount while a saved change is read back; keep the member's place.
  const [activeTab, setActiveTab] = useState("overview");
  const childGoal = action ? data.draftGoal : undefined;
  const showReadError = data.isError || data.isAccessDenied;
  const refreshNotice = showReadError && (
    <div className="space-y-3">
      <p role="alert" className="text-sm text-muted-foreground">
        {data.goal || childGoal
          ? "Unable to refresh goal details. Showing the last loaded details."
          : "Unable to load goal details."}
      </p>
      <Button
        type="button"
        variant="outline"
        disabled={data.isFetching}
        onClick={() => { void data.refetchGoal(); }}
      >
        Try again
      </Button>
    </div>
  );

  const canShowLinkCandidates = [data.dependentReads.assignments, data.dependentReads.linkedTransactions]
    .every((read) => read.canShowRows && read.status !== "unavailable");
  const linkExclusions = data.dependentReads.linkedTransactions.status === "ready"
    ? data.linkedTransactionIds
    : new Set(data.goalTransactions.map((link) => link.transactionId));
  const assignmentActionNotice = (
    <>
      {refreshNotice}
      <GoalDependentRead label="assignments" read={data.dependentReads.assignments} />
      {data.hasAutoSyncAssignments && (
        <p className="text-sm text-muted-foreground">This goal uses auto-synced accounts.</p>
      )}
    </>
  );

  function closeChild() {
    if (action) closeAction(action);
  }

  function setChildOpen(name: GoalAction, value: SetStateAction<boolean>) {
    const isOpen = action?.name === name;
    const next = typeof value === "function" ? value(isOpen) : value;
    if (next === isOpen) return;
    const blocked = (name === "contribution" && !data.canContribute) ||
      (name === "link" && !data.canLinkTransactions);
    if (next && blocked) return;
    if (next) openAction(name);
    else closeChild();
  }

  return (
    <Dialog open={open} onOpenChange={(value) => (!value ? onClose() : null)}>
      <DialogContent aria-describedby={undefined} className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Goal details</DialogTitle>
        </DialogHeader>

        {discarded && (
          <p role="status" className="text-sm text-muted-foreground">
            The goal form closed. Any unsaved changes were discarded.
          </p>
        )}

        {!childGoal && refreshNotice}
        {data.goal ? (
          <GoalDetailTabs
            activeTab={activeTab}
            onTabChange={setActiveTab}
            goal={data.goal}
            goalId={goalId}
            formatCurrency={formatGoalCurrency}
            onEdit={() => openAction("edit")}
            onClose={onClose}
            percentComplete={data.percentComplete}
            progressAmount={data.progressAmount}
            targetAmount={data.targetAmount}
            remainingAmount={data.remainingAmount}
            usesHoldings={!!data.usesHoldings}
            scenarioDescriptions={data.scenarioDescriptions}
            scenarioKey={state.scenarioKey}
            setScenarioKey={state.setScenarioKey}
            payoffScenarios={data.payoffScenarios}
            availableScenarioKeys={data.availableScenarioKeys}
            scenarioLabels={data.scenarioLabels}
            scenarioData={state.scenarioData}
            customPayment={state.customPayment}
            setCustomPayment={state.setCustomPayment}
            customOneTime={state.customOneTime}
            setCustomOneTime={state.setCustomOneTime}
            handleCustomPayoff={state.handleCustomPayoff}
            calculatePayoff={data.calculatePayoff}
            handleRunStrategies={state.handleRunStrategies}
            canRunStrategies={data.canRunStrategies}
            debtStrategy={data.debtStrategy}
            snowballRows={state.snowballRows}
            avalancheRows={state.avalancheRows}
            contributionEnabled={data.contributionEnabled}
            hasAutoSyncAssignments={data.hasAutoSyncAssignments}
            canContribute={data.canContribute}
            setContributionModalOpen={(value) => setChildOpen("contribution", value)}
            canLinkTransactions={data.canLinkTransactions}
            setLinkModalOpen={(value) => setChildOpen("link", value)}
            assignments={data.assignments}
            usesContributionSource={data.usesContributionSource}
            filteredAccounts={data.filteredAccounts}
            assignmentAccountId={state.assignmentAccountId}
            setAssignmentAccountId={state.setAssignmentAccountId}
            assignmentType={state.assignmentType}
            setAssignmentType={state.setAssignmentType}
            partialAmount={state.partialAmount}
            setPartialAmount={state.setPartialAmount}
            disableFullBalanceAssignment={data.disableFullBalanceAssignment}
            handleAssign={state.handleAssign}
            canAssign={state.canAssign}
            isAssigning={data.assignAccount.isPending}
            transfers={data.transfers}
            setTransferOpen={(value) => setChildOpen("transfer", value)}
            transferDisabled={data.transferDisabled}
            transferDisabledReason={data.transferDisabledReason}
            activity={data.activity}
            goalTransactions={data.goalTransactions}
            unlinkTransaction={data.unlinkTransaction}
            linkDisabledReason={data.linkDisabledReason}
            contributions={data.contributions}
            dependentReads={data.dependentReads}
            debtAccountId={data.debtAccountId}
            paymentTransactions={data.paymentTransactions}
          />
        ) : !showReadError && (
          <div className="text-sm text-muted-foreground" role="status" aria-live="polite">Loading goal...</div>
        )}
      </DialogContent>

      {childGoal && action?.name === "transfer" && (
        <GoalTransferModal open onClose={closeChild} sourceGoal={childGoal} refreshNotice={refreshNotice} />
      )}

      {childGoal && action?.name === "edit" && (
        <GoalEditModal open onClose={closeChild} goal={childGoal} refreshNotice={refreshNotice} />
      )}

      {childGoal && action?.name === "link" && (
        <GoalTransactionLinkModal
          open
          onClose={closeChild}
          goal={childGoal}
          linkedIds={canShowLinkCandidates ? linkExclusions : undefined}
          refreshNotice={(
            <>
              {assignmentActionNotice}
              <GoalDependentRead label="linked transactions" read={data.dependentReads.linkedTransactions} />
            </>
          )}
          canSubmit={data.canLinkTransactions && !data.isFetching && !data.isError}
        />
      )}

      {childGoal && action?.name === "contribution" && (
        <GoalContributionModal
          open
          onClose={closeChild}
          goal={childGoal}
          refreshNotice={assignmentActionNotice}
          canSubmit={data.canContribute}
        />
      )}
    </Dialog>
  );
}
