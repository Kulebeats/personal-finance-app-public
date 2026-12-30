import { describe, expect, it } from "vitest";
import type { ZodTypeAny } from "zod";
import { createAccountSchema } from "../../../modules/accounts/accounts.validation";
import { createBudgetSchema, updateBudgetSchema } from "../../../modules/budgets/budgets.validation";
import { createCategoryGroupSchema, createCategorySchema } from "../../../modules/categories/categories.validation";
import { CreateFilterPresetSchema, UpdateFilterPresetSchema } from "../../../modules/filter-presets/filter-presets.validation";
import { createInvestmentGoalSchema, createPayDownGoalSchema, createSaveUpGoalSchema } from "../../../modules/goals/goals.validation";
import { createHouseholdSchema } from "../../../modules/household/household.validation";
import { createSecuritySchema } from "../../../modules/investments/investments.validation";
import { createMerchantSchema, updateMerchantSchema } from "../../../modules/merchants/merchants.validation";
import { createTransactionSchema as receiptTransactionSchema } from "../../../modules/receipts/receipts.validation";
import { createRecurringSchema, updateRecurringSchema } from "../../../modules/recurring/recurring.validation";
import { createRuleSchema } from "../../../modules/rules/rules.validation";
import { createTransactionSchema, updateTransactionSchema } from "../../../modules/transactions/transactions.validation";

const schemas: Array<[string, ZodTypeAny]> = [
  ["account", createAccountSchema],
  ["budget", createBudgetSchema], ["budget rename", updateBudgetSchema],
  ["category group", createCategoryGroupSchema], ["category", createCategorySchema],
  ["filter preset", CreateFilterPresetSchema], ["filter preset rename", UpdateFilterPresetSchema],
  ["save-up goal", createSaveUpGoalSchema], ["pay-down goal", createPayDownGoalSchema], ["investment goal", createInvestmentGoalSchema],
  ["household", createHouseholdSchema], ["security", createSecuritySchema],
  ["merchant", createMerchantSchema], ["merchant rename", updateMerchantSchema],
  ["receipt transaction", receiptTransactionSchema],
  ["recurring rule", createRecurringSchema], ["recurring rename", updateRecurringSchema],
  ["rule", createRuleSchema],
  ["transaction", createTransactionSchema], ["transaction rename", updateTransactionSchema],
];

/** The problems reported for the name alone; the other required fields are left out on purpose. */
function nameProblems(schema: ZodTypeAny, name: string): string[] {
  const result = schema.safeParse({ name });
  return result.success ? [] : result.error.issues.filter(({ path }) => path[0] === "name").map(({ message }) => message);
}

describe("a name needs a visible character (NEW-33)", () => {
  it.each(schemas)("%s refuses a name of spaces and accepts an ordinary one", (_form, schema) => {
    expect(nameProblems(schema, " \t ")).toEqual(["Name is required"]);
    expect(nameProblems(schema, "")).toHaveLength(1);
    expect(nameProblems(schema, " Corner shop ")).toEqual([]);
  });

  it("keeps the name as typed", () => {
    expect(createMerchantSchema.parse({ name: " Corner shop " }).name).toBe(" Corner shop ");
  });
});
