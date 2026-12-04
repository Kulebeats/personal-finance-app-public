import type { useBudgetModals } from "../hooks/useBudgetModals";
import type { useBudgetPageData } from "../hooks/useBudgetPageData";
import { BudgetEditModal } from "./BudgetEditModal";
import { ForecastEditModal } from "./ForecastEditModal";

interface BudgetDatedEditorsProps {
  modals: Pick<ReturnType<typeof useBudgetModals>,
    | "budgetEdit"
    | "budgetEditDefaultApplyScope"
    | "budgetEditOpener"
    | "closeBudgetEdit"
    | "handleBudgetEditSave"
    | "forecastEdit"
    | "forecastEditDefaultApplyScope"
    | "closeForecastEdit"
    | "handleForecastEditSave"
  >;
  mutations: Pick<ReturnType<typeof useBudgetPageData>,
    "updateBudget" | "updateBudgetForecast" | "createBudget"
  >;
}

export function BudgetDatedEditors({ modals, mutations }: BudgetDatedEditorsProps) {
  const isBudgetEditSaving =
    mutations.updateBudget.isPending ||
    mutations.updateBudgetForecast.isPending ||
    mutations.createBudget.isPending;

  return (
    <>
      <BudgetEditModal
        isOpen={Boolean(modals.budgetEdit)}
        onClose={modals.closeBudgetEdit}
        data={modals.budgetEdit}
        defaultApplyScope={modals.budgetEditDefaultApplyScope}
        isSaving={isBudgetEditSaving}
        onSave={modals.handleBudgetEditSave}
        opener={modals.budgetEditOpener}
      />
      <ForecastEditModal
        isOpen={Boolean(modals.forecastEdit)}
        onClose={modals.closeForecastEdit}
        data={modals.forecastEdit}
        defaultApplyScope={modals.forecastEditDefaultApplyScope}
        isSaving={mutations.updateBudgetForecast.isPending}
        onSave={modals.handleForecastEditSave}
      />
    </>
  );
}
