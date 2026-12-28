import { sql, type SQLWrapper } from "drizzle-orm";
import { NON_MONTHLY_GROUP_MARKER } from "@shared/budget-flex";

// The category-group types the budget readers count (#343, R5-04). A group
// may be typed 'expense' or 'expenses' (both allowed by categories.validation);
// progress, spend, the historical preview and confirmed apply read the same set.
export const BUDGET_GROUP_TYPES = sql.raw("('expense','expenses','income')");

/** Whether a group's expenses count against the Flexible budget (see @shared/budget-flex). */
export const isFlexibleGroup = (budgetMode: SQLWrapper, name: SQLWrapper) =>
  sql`(${budgetMode} is distinct from 'by_group' and position(${NON_MONTHLY_GROUP_MARKER}::text in lower(${name}))=0)`;
