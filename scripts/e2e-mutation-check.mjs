#!/usr/bin/env node
/**
 * QA-01 / R20.2 CI mutation check.
 *
 * Runs each mutation-checked spec with PFA_E2E_MUTATION=each-step and only its
 * `mutant:` tests (e2e/utils/mutants.ts). A corrupt mutant sends one submit
 * with one field changed, so the write succeeds with a wrong value and only
 * the spec's read-back can catch it (e2e/utils/submit.ts). A green mutant
 * means the spec's assertions do not depend on that write, so this fails.
 *
 * A red mutant counts as killed only when the test annotated it
 * mutation-killed-by: the server accepted the rewritten request (its own
 * 2xx) and the failure came from the read-back the spec declares for that
 * step. A mutation-invalid annotation (field never sent, write rejected,
 * failure outside the read-back), or a red mutant with neither annotation
 * (e.g. a test timeout), fails this script. It also fails when a spec yields
 * no mutants, or
 * when Playwright itself errors outside a test (a config or server failure is
 * not a red mutant).
 *
 * Profiles: with no argument it runs the test-mode specs (smoke and
 * completion configs). `--profile production` runs the production-*.spec.ts
 * mutants against playwright.production.config.ts, whose server serves the
 * built client with CSRF and the limiters live, so CI runs it after
 * `npx vite build`.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { MUTATION_PROJECT, declaredWriteErrors, directWriteErrors, ledgerErrors, readLedger, rewroteExpected } from './e2e-exempt-writes.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const COMPLETION = 'playwright.completion.config.ts';
const SMOKE = 'playwright.config.ts';
const PRODUCTION = 'playwright.production.config.ts';
/**
 * Each mutation-checked spec, and the exact mutants it must yield. A mutant is
 * its journey (the testWithMutants title), its submit step's name, and the
 * request it corrupts: method, path (a string, or a RegExp tested against the
 * rewritten request's pathname) and body field. The test's mutation-target
 * annotation must equal one entry, and its kill evidence must come from a
 * request with that method, path and field, plus the exact body keys of each
 * exempt write that credits that mutant (e2e/utils/mutants.ts). So a mutant
 * that disappears, is renamed, or is swapped for another write under the same
 * step name fails the check, as does an unexpected one.
 *
 * `bind` names the body field that ties a write to the journey's own record
 * (the split-save expenses' accountId): the rewritten request must have carried
 * the journey's own id in it (e2e/utils/submit.ts), so two journeys that send
 * the same write cannot both earn their kills on one record.
 */
const m = (journey, step, method, path, field, bind = null) => ({ journey, step, method, path, field, bind });
const TRANSACTIONS = '/api/transactions';
const ACCOUNTS = '/api/accounts';
const REPORT_WIDGETS = '/api/settings/report-widgets';
const SPECS = [
  { spec: 'e2e/completion-new37-filter-presets.spec.ts', config: COMPLETION, mutants: [
    m('saves and deletes a Transactions filter preset through the signed browser', 'transactions-preset-search', 'POST', '/api/filter-presets', 'filters.search', 'name')] },
  { spec: 'e2e/completion-new37-merchant-export.spec.ts', config: COMPLETION, mutants: [
    m('exports the filtered Merchants view through the real browser download', 'current-merchant-view', 'POST', '/api/reports/exports', 'merchantViewIds.0')] },
  { spec: 'e2e/completion-c306-erasure-history.spec.ts', config: COMPLETION, mutants: [
    m('a remaining member opens closed SIP purchase history in a fresh session after erasure', 'sip-erasure-reference', 'POST', /^\/api\/investments\/recurring\/[^/]+\/occurrences\/[^/]+\/confirm$/, 'brokerReference')] },
  { spec: 'e2e/completion-r12-holdings-currency.spec.ts', config: COMPLETION, mutants: [
    m('switches actual holding and portfolio values between ZMW and USD without changing financial records', 'zmw-opening', 'POST', '/api/investments/holdings', 'quantity')] },
  { spec: 'e2e/completion-r13-bond-entry.spec.ts', config: COMPLETION, mutants: [
    m('an empty-equity user records an accountless reopened950/face1000 bond through Investments and reloads its real issue schedule', 'grz-bond', 'POST', '/api/grz/bonds', 'purchasePrice')] },
  { spec: 'e2e/completion-r13-grz-evidence.spec.ts', config: COMPLETION, mutants: [
    m('an acquired bond records explicit basis and two same-day market forms, survives reload, and changes wealth without posting cash', 'grz-bond', 'POST', '/api/grz/bonds', 'purchasePrice'),
    m('an acquired bond records explicit basis and two same-day market forms, survives reload, and changes wealth without posting cash', 'acquisition-evidence', 'POST', /^\/api\/grz\/bonds\/[^/]+\/principal-basis$/, 'sourceReference')] },
  { spec: 'e2e/completion-r13-holding-delete.spec.ts', config: COMPLETION, mutants: [
    m('refuses removal of a genuinely fully sold holding and retains its booked financial history', 'holding-opening', 'POST', '/api/investments/holdings', 'quantity')] },
  { spec: 'e2e/completion-r13-sip-plan.spec.ts', config: COMPLETION, mutants: [
    m('records a native USD SIP under ZMW display, confirms its signed terms and reloads it inactive', 'sip-plan', 'POST', '/api/investments/recurring', 'amount')] },
  { spec: 'e2e/completion-c306-actual-fills.spec.ts', config: COMPLETION, mutants: [
    m('records two final-statement SIP fills, retries the original confirmation and reloads the closure', 'sip-final-statement', 'POST', /^\/api\/investments\/recurring\/[^/]+\/occurrences\/[^/]+\/confirm$/, 'fills.1.fees')] },
  { spec: 'e2e/journey-first-household.spec.ts', config: COMPLETION, mutants: [
    m('first household: sign-up to report through the real UI @phone', 'transaction', 'POST', TRANSACTIONS, 'amount'),
    m('first household: sign-up to report through the real UI @phone', 'budget', 'POST', '/api/budgets', 'amount')] },
  { spec: 'e2e/accounts.spec.ts', config: SMOKE, mutants: [
    m('creates a cash account and reads it back', 'account', 'POST', ACCOUNTS, 'name')] },
  { spec: 'e2e/transactions.spec.ts', config: SMOKE, mutants: [
    m('creates an expense and reads it back', 'transaction', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/budget.spec.ts', config: SMOKE, mutants: [
    m('a new limit is saved and read back', 'budget-limit', 'PUT', /^\/api\/budgets\/forecast\/[0-9a-f-]+$/, 'amount')] },
  { spec: 'e2e/organization.spec.ts', config: SMOKE, mutants: [
    m('renames a tag and reads it back', 'tag-edit', 'PUT', /^\/api\/tags\/[0-9a-f-]+$/, 'name')] },
  { spec: 'e2e/goals.spec.ts', config: SMOKE, mutants: [
    m('creates a save-up goal through the wizard and shows it in the list', 'goal', 'POST', '/api/goals', 'targetAmount')] },
  { spec: 'e2e/recurring.spec.ts', config: SMOKE, mutants: [
    m('Add Recurring submits a weekly rule that the list, the API and the database read back', 'recurring-create', 'POST', '/api/recurring/transaction', 'amount'),
    m('Add Recurring submits a monthly rule whose next due date the API and the database read back', 'recurring-create-monthly', 'POST', '/api/recurring/transaction', 'amount')] },
  { spec: 'e2e/auth.spec.ts', config: SMOKE, mutants: [
    m('Remember Me signs in with the 30-day session lifetime', 'remember-me', 'POST', '/api/auth/login', 'rememberMe')] },
  { spec: 'e2e/completion-ah13-shared-views.spec.ts', config: COMPLETION, mutants: [
    m('an owner saves a shared view that persists and applies to Transactions', 'shared-view', 'POST', '/api/settings/saved-views', 'name')] },
  { spec: 'e2e/completion-fin09-partial-assignment.spec.ts', config: COMPLETION, mutants: [
    m('a partial Goal Detail assignment saves only the entered amount', 'partial-assignment', 'POST', /^\/api\/goals\/[0-9a-f-]+\/assign-account$/, 'partialAmount', 'accountId')] },
  { spec: 'e2e/completion-j04-account-transfer.spec.ts', config: COMPLETION, mutants: [
    m('a transfer moves money between two accounts, then is changed and deleted from its details', 'account-transfer', 'POST', '/api/transactions/transfer', 'amount'),
    m('a transfer moves money between two accounts, then is changed and deleted from its details', 'account-transfer-edit', 'PUT', /^\/api\/transactions\/transfer\/[0-9a-f-]+$/, 'amount'),
    m('a transfer between currencies needs a rate and keeps it when the amount changes', 'account-transfer-rate', 'POST', '/api/transactions/transfer', 'fxRate')] },
  { spec: 'e2e/completion-j07-organisation.spec.ts', config: COMPLETION, mutants: [
    m('a merchant merge is undone after an edit, and an archived merchant is restored', 'merchant-merge', 'POST', /^\/api\/merchants\/[0-9a-f-]+\/merge$/, 'targetMerchantId'),
    m('a rule is previewed without changes, then applied only to the past transactions it matches', 'rule-apply-to-past', 'POST', '/api/rules', 'actions.0.value')] },
  { spec: 'e2e/completion-j07-merchant-assets.spec.ts', config: COMPLETION, mutants: [
    m('a merchant gets an alias and a logo that later saves keep, and loses them only when asked', 'merchant-alias', 'POST', /^\/api\/merchants\/[0-9a-f-]+\/aliases$/, 'aliasName'),
    m('Add Merchant retries a failed logo upload on the saved merchant', 'merchant-create-notes', 'POST', '/api/merchants', 'notes')] },
  { spec: 'e2e/completion-j07-categories.spec.ts', config: COMPLETION, mutants: [
    m('a category group and category are created, renamed, archived and restored in Settings', 'category-group', 'POST', '/api/categories/groups', 'name'),
    m('a category group and category are created, renamed, archived and restored in Settings', 'category', 'POST', '/api/categories', 'name'),
    m('a category group and category are created, renamed, archived and restored in Settings', 'category-rename', 'PUT', /^\/api\/categories\/[0-9a-f-]+$/, 'name')] },
  { spec: 'e2e/completion-j07-reorder.spec.ts', config: COMPLETION, mutants: [
    m('a category moved with the keyboard keeps its new place, and a hidden archived one keeps its own', 'category-order', 'PUT', '/api/categories/reorder', 'categoryIds.0')] },
  { spec: 'e2e/completion-transactions-bulk.spec.ts', config: COMPLETION, mutants: [
    m('transactions picked by hand are categorized, tagged, reviewed and deleted together', 'bulk-category', 'PUT', '/api/transactions/bulk-category', 'categoryId'),
    m('transactions picked by hand are categorized, tagged, reviewed and deleted together', 'bulk-tags', 'PUT', '/api/transactions/bulk-tags', 'tagIds.0'),
    m('transactions picked by hand are categorized, tagged, reviewed and deleted together', 'bulk-review', 'PUT', '/api/transactions/bulk-review', 'reviewed'),
    m('transactions picked by hand are categorized, tagged, reviewed and deleted together', 'bulk-delete', 'DELETE', '/api/transactions/bulk', 'transactionIds.0')] },
  { spec: 'e2e/completion-fin06-refunds.spec.ts', config: COMPLETION, mutants: [
    m('a refund is linked to the expense it pays back, which lowers that month\'s budget spend, then unlinked', 'refund-link',
      'PUT', /^\/api\/transactions\/[0-9a-f-]+\/refund-of$/, 'originalTransactionId')] },
  { spec: 'e2e/completion-recurring-detect.spec.ts', config: COMPLETION, mutants: [
    m('a payment found in the history becomes one rule on the chosen account, and is not offered again', 'recurring-confirm', 'POST', '/api/recurring/confirm', 'accountId')] },
  { spec: 'e2e/completion-j10-recurring-edit.spec.ts', config: COMPLETION, mutants: [
    m('a monthly bill moves to a new day, amount and end date, and stays on that day until it ends', 'recurring-edit', 'PUT', /^\/api\/recurring\/[0-9a-f-]+$/, 'amount.amount')] },
  { spec: 'e2e/completion-j08-budget-move.spec.ts', config: COMPLETION, mutants: [
    m('an overspent budget is topped up from another for one month, and all limits are cleared on request', 'budget-move', 'POST', '/api/budgets/move', 'amount')] },
  { spec: 'e2e/completion-j08-budget-rollover.spec.ts', config: COMPLETION, mutants: [
    m('last month\'s unspent budget is carried once, after both rollover switches are on', 'budget-rollover-switch', 'PUT', /^\/api\/budgets\/[0-9a-f-]+$/, 'rolloverEnabled'),
    m('last month\'s unspent budget is carried once, after both rollover switches are on', 'household-rollover-switch', 'PUT', '/api/settings/preferences', 'autoRolloverBudget')] },
  { spec: 'e2e/completion-j09-goal-account-contribution.spec.ts', config: COMPLETION, mutants: [
    m('a goal is paid from an account, and going past its target needs a yes', 'goal-account-contribution', 'POST', /^\/api\/goals\/[0-9a-f-]+\/contributions\/from-account$/, 'amount')] },
  { spec: 'e2e/completion-j09-goal-lifecycle.spec.ts', config: COMPLETION, mutants: [
    m('a goal contribution is reversed and the goal is completed, reopened, archived and restored', 'goal-contribution', 'POST', /^\/api\/goals\/[0-9a-f-]+\/contribute$/, 'amount')] },
  { spec: 'e2e/completion-j09-debt-payoff.spec.ts', config: COMPLETION, mutants: [
    m('a debt\'s payoff plan follows its new terms, and two debts are compared both ways', 'debt-goal-edit', 'PUT', /^\/api\/goals\/[0-9a-f-]+$/, 'monthlyPayment.amount')] },
  { spec: 'e2e/completion-fin17-summary-refresh.spec.ts', config: COMPLETION, mutants: [
    m('the transaction summary refreshes after a transaction is added', 'transaction', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/completion-new28-transaction-owner.spec.ts', config: COMPLETION, mutants: [
    m('a Shared expense persists with no owner and reaches a cached household member on remount', 'shared-transaction', 'POST', TRANSACTIONS, 'amount', 'accountId')] },
  { spec: 'e2e/completion-new37-transaction-files.spec.ts', config: COMPLETION, mutants: [
    m('a transaction keeps an edited note and a file that opens, downloads and is deleted', 'transaction-note', 'PUT', /^\/api\/transactions\/[0-9a-f-]+$/, 'notes')] },
  { spec: 'e2e/completion-new37-dashboard-transaction.spec.ts', config: COMPLETION, mutants: [
    m('a dashboard transaction opens as saved, then is changed and deleted', 'dashboard-transaction-edit', 'PUT', /^\/api\/transactions\/[0-9a-f-]+$/, 'amount')] },
  { spec: 'e2e/completion-new37-dashboard-layout.spec.ts', config: COMPLETION, mutants: [
    m('a signed-in user hides a dashboard widget and keeps the layout after reload @phone', 'dashboard-budget-summary',
      'PUT', '/api/settings/display', 'dashboardWidgets.widgets.1.enabled', 'dashboardWidgets.widgets.1.id')] },
  { spec: 'e2e/completion-r02.spec.ts', config: COMPLETION, mutants: [
    m('verified household-free entry creates a household before financial mounting', 'household', 'POST', '/api/household', 'name')] },
  { spec: 'e2e/completion-r02-defaults.spec.ts', config: COMPLETION, mutants: [
    m('new household defaults support a real category-picker transaction', 'transaction', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/completion-r04-shared-owner.spec.ts', config: COMPLETION, mutants: [
    m('Shared account creation retains null ownership through SQL, filters, reload and fresh login', 'shared-account', 'POST', ACCOUNTS, 'name')] },
  { spec: 'e2e/completion-r04-transaction-rule.spec.ts', config: COMPLETION, mutants: [
    m('saved transaction creates a household rule with category and tag IDs', 'rule', 'POST', '/api/rules', 'name'),
    m('a privacy-only edit from the transaction list preserves the original expense and hides it from a household peer', 'privacy-edit', 'PUT', /^\/api\/transactions\/[0-9a-f-]+$/, 'isPrivate')] },
  { spec: 'e2e/completion-r05-notification-recap.spec.ts', config: COMPLETION, mutants: [
    m('notification threshold, independent recap day and display saves persist through fresh reads and reloads', 'recap-day', 'PATCH', '/api/weekly-recap/settings', 'dayOfWeek')] },
  { spec: 'e2e/completion-r05-personal-preferences.spec.ts', config: COMPLETION, mutants: [
    m('personal settings save all nine offered fields and survive a fresh server read', 'preferences', 'PUT', '/api/settings/user-preferences', 'ocrConfidenceThreshold'),
    m('first personal account appears under default All, while saved Shared shows a filtered empty state', 'account-filter', 'PUT', '/api/settings/user-preferences', 'defaultAccountFilter')] },
  { spec: 'e2e/completion-r05-household-general.spec.ts', config: COMPLETION, mutants: [
    m('a household owner renames it without changing the currency or fiscal year', 'household-rename',
      'PUT', '/api/household/general', 'name')] },
  { spec: 'e2e/completion-j05-balance-history-import.spec.ts', config: COMPLETION, mutants: [
    m('a balance history file is imported to the cent, and its download can be imported again', 'balance-history-import', 'POST', /^\/api\/accounts\/[0-9a-f-]+\/balance-history\/import$/, 'data.1.amount')] },
  { spec: 'e2e/completion-j04-account-edit.spec.ts', config: COMPLETION, mutants: [
    m('an account is edited, refused when it changed elsewhere, and deleted from its own page', 'account-edit', 'PUT', /^\/api\/accounts\/[0-9a-f-]+$/, 'name')] },
  { spec: 'e2e/completion-r08-reconcile-balance.spec.ts', config: COMPLETION, mutants: [
    m('account detail previews a card statement and posts one reviewed correction', 'card', 'POST', ACCOUNTS, 'initialBalance')] },
  { spec: 'e2e/completion-qa01-receipts.spec.ts', config: COMPLETION, mutants: [
    m('a scanned receipt is corrected and saved once as an expense on the chosen account @phone', 'receipt-expense', 'POST', /^\/api\/receipts\/[0-9a-f-]+\/create-transaction$/, 'amount', 'accountId')] },
  { spec: 'e2e/completion-j13-receipt-match.spec.ts', config: COMPLETION, mutants: [
    m('an owner links an uploaded receipt to a chosen existing purchase and reads it back after reload', 'receipt-match',
      'POST', /^\/api\/receipts\/[0-9a-f-]+\/match$/, 'transactionId')] },
  { spec: 'e2e/completion-j13-receipt-lifecycle.spec.ts', config: COMPLETION, mutants: [
    m('an owner scans a receipt, retries matching and deletes the receipt and its files', 'receipt-lifecycle-ocr',
      'POST', /^\/api\/receipts\/[0-9a-f-]+\/ocr-results$/, 'amount')] },
  { spec: 'e2e/completion-r08-split-save.spec.ts', config: COMPLETION, mutants: [
    m('split save retains the recorded cash balance impact after reopen and reload', 'cash expense', 'POST', TRANSACTIONS, 'amount', 'accountId'),
    m('split save retains the recorded credit balance impact after reopen and reload', 'credit expense', 'POST', TRANSACTIONS, 'amount', 'accountId')] },
  { spec: 'e2e/completion-r09-csv-dates.spec.ts', config: COMPLETION, mutants: [
    m('R09: Account Detail blocks an impossible later date and posts the changed format', 'r09-account-csv-import', 'POST', /^\/api\/accounts\/[0-9a-f-]+\/transactions\/import$/, 'transactions.1.amount'),
    m('R09: the wizard blocks an impossible later date and posts the reviewed format and raw Notes alias', 'r09-global-csv-import', 'POST', '/api/import/execute', 'rows.1.Amount', 'targetAccountId')] },
  { spec: 'e2e/completion-r10-budget-preview.spec.ts', config: COMPLETION, mutants: [
    m('confirmed suggestion creates a limit only for the selected month', 'budget-apply', 'POST', '/api/budgets/recalculate/apply', 'operationId')] },
  { spec: 'e2e/completion-r20.spec.ts', config: COMPLETION, mutants: [
    m('Golden A UI submissions persist through reload', 'expense', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/completion-r05-report-preferences.spec.ts', config: COMPLETION, mutants: [
    m('report setup, customization and reset survive fresh login and stay within the user', 'onboarding-setup', 'PATCH', REPORT_WIDGETS, 'hasCompletedWidgetSetup'),
    m('report setup, customization and reset survive fresh login and stay within the user', 'onboarding-choice', 'PATCH', REPORT_WIDGETS, 'optionalWidgets.categoryBreakdown.enabled'),
    m('report setup, customization and reset survive fresh login and stay within the user', 'onboarding-core', 'PATCH', REPORT_WIDGETS, 'coreWidgets.summaryCards.enabled'),
    m('report setup, customization and reset survive fresh login and stay within the user', 'hide-category', 'PATCH', REPORT_WIDGETS, 'optionalWidgets.categoryBreakdown.enabled'),
    m('browser-injected report save HTTP 503 retains the layout draft and retries against the real server', 'onboarding-skip', 'PATCH', REPORT_WIDGETS, 'hasCompletedWidgetSetup'),
    m('browser-injected report save HTTP 503 retains the layout draft and retries against the real server', 'retry-save', 'PATCH', REPORT_WIDGETS, 'optionalWidgets.monthlyTrends.enabled')] },
  { spec: 'e2e/completion-imp01-import-wizard.spec.ts', config: COMPLETION, mutants: [
    m('IMP-01: templates download with their headers, and a synthetic .xlsx imports through the wizard', 'import-execute', 'POST', '/api/import/execute', 'rows.1.Amount')] },
  { spec: 'e2e/completion-ops012-thandi-local.spec.ts', config: COMPLETION, mutants: [
    m('with no provider configured Thandi labels its answer as a local summary', 'thandi-chat', 'POST', '/api/ai/chat', 'message')] },
  { spec: 'e2e/completion-ah05-invitations.spec.ts', config: COMPLETION, mutants: [
    m('an owner invites a member, sees it pending, resends it and revokes it', 'invite', 'POST', '/api/household/invite', 'email')] },
  { spec: 'e2e/completion-ah05-membership.spec.ts', config: COMPLETION, mutants: [
    m('an invitee accepts at /invite/:code, then leaves the household', 'invite', 'POST', '/api/household/invite', 'email'),
    m('an owner changes a member to View Only and reads back that member\'s role', 'household-member-role',
      'PUT', /^\/api\/household\/members\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/role$/i, 'role')] },
  { spec: 'e2e/completion-ah13-invite-roles.spec.ts', config: COMPLETION, mutants: [
    m('an owner invites an Admin and the intended recipient joins', 'invite-admin-role', 'POST', '/api/household/invite', 'role'),
    m('an owner invites a View Only member and the intended recipient joins', 'invite-view-only-role', 'POST', '/api/household/invite', 'role'),
    m('an owner invites a Professional and the intended recipient joins', 'invite-professional-role', 'POST', '/api/household/invite', 'role')] },
  { spec: 'e2e/completion-r05-household-fx.spec.ts', config: COMPLETION, mutants: [
    m('a household exchange rate persists only for the household that confirmed it', 'household-fx-rate',
      'POST', '/api/investments/fx-rates', 'rate')] },
  { spec: 'e2e/completion-ah07-profile.spec.ts', config: COMPLETION, mutants: [
    m('a signed-in user saves a Profile bio and reads it back after reload', 'profile-bio', 'PUT', '/api/settings/profile', 'bio')] },
  { spec: 'e2e/completion-r13-trade-fees.spec.ts', config: COMPLETION, mutants: [
    m('books fee-inclusive fractional trades from the holding dialog and reads back the FIFO gain', 'buy', 'POST', '/api/investments/transactions', 'transactionDate')] },
  { spec: 'e2e/completion-r13-opening-retry.spec.ts', config: COMPLETION, mutants: [
    m('recovers a committed opening through the other page control after losing its acknowledgement', 'custody-account', 'POST', ACCOUNTS, 'initialBalance')] },
  { spec: 'e2e/completion-r16-quiet-hours.spec.ts', config: COMPLETION, mutants: [
    m('a signed-in user reviews and saves overnight quiet hours once', 'quiet-hours-enabled',
      'PUT', '/api/notifications/quiet-hours', 'enabled')] },
  { spec: 'e2e/production-csrf.spec.ts', config: PRODUCTION, mutants: [
    m('a write from a second browser context without the session\'s CSRF token is refused', 'account', 'POST', ACCOUNTS, 'initialBalance'),
    m('e-mail verification works from a fresh browser that never held the registering session', 'register', 'POST', '/api/auth/register', 'fullName')] },
  { spec: 'e2e/production-mail-links.spec.ts', config: PRODUCTION, mutants: [
    m('the mailed verification link verifies the account from a fresh browser, once', 'register', 'POST', '/api/auth/register', 'fullName')] },
  { spec: 'e2e/production-r15-receipt-scan.spec.ts', config: PRODUCTION, mutants: [
    m('a receipt is scanned in the browser under the deployed security policy', 'receipt-scan', 'POST', /^\/api\/receipts\/[0-9a-f-]+\/ocr-results$/, 'amount')] },
  { spec: 'e2e/production-r03-invite-delivered.spec.ts', config: PRODUCTION, mutants: [
    m('the SMTP-delivered invitation joins its intended recipient from a fresh browser', 'invite-role', 'POST', '/api/household/invite', 'role')] },
];

const R05_REPORTS = 'e2e/completion-r05-report-preferences.spec.ts';
/** "Skip for Now" on the Reports onboarding persists hasCompletedWidgetSetup; its mutant lives here. */
const ONBOARDING_SKIP = { spec: R05_REPORTS, step: 'onboarding-skip' };
/** "Save & Continue" on the Reports onboarding persists the setup flag, the optional widgets chosen and the core set; their mutants live here. */
const ONBOARDING_SETUP = { spec: R05_REPORTS, step: 'onboarding-setup' };
const ONBOARDING_CHOICE = { spec: R05_REPORTS, step: 'onboarding-choice' };
const ONBOARDING_CORE = { spec: R05_REPORTS, step: 'onboarding-core' };
/** A successful login's rememberMe flag sets the stored session lifetime; its mutant lives here. */
const REMEMBER_ME = { spec: 'e2e/auth.spec.ts', step: 'remember-me' };
/** The Accounts owner filter's save persists defaultAccountFilter; its mutant lives here. */
const ACCOUNT_FILTER = { spec: 'e2e/completion-r05-personal-preferences.spec.ts', step: 'account-filter' };

/**
 * A write an exempt spec has the server accept: its method, its path, and each
 * top-level key of its JSON body, with the mutant that covers that key or the
 * reason none can (scripts/e2e-exempt-writes.mjs). A covering mutant must
 * corrupt the same method and path in a field under that key.
 */
const w = (method, path, keys) => ({ method, path, keys });
const REFUSED_IF_CHANGED = 'a changed value is refused (4xx), so a corrupted write is never accepted, and it is not stored';
const LOGIN_FORM = w('POST', '/api/auth/login', { email: REFUSED_IF_CHANGED, password: REFUSED_IF_CHANGED, rememberMe: REMEMBER_ME });
const LOGOUT = w('POST', '/api/auth/logout', {});
const STEP_UP = w('POST', '/api/settings/security/step-up', { password: REFUSED_IF_CHANGED });
const REPORTS_SKIP = w('PATCH', REPORT_WIDGETS, { hasCompletedWidgetSetup: ONBOARDING_SKIP });
const REPORTS_SAVE = w('PATCH', REPORT_WIDGETS, {
  hasCompletedWidgetSetup: ONBOARDING_SETUP, coreWidgets: ONBOARDING_CORE, optionalWidgets: ONBOARDING_CHOICE,
});
const OWNER_FILTER = w('PUT', '/api/settings/user-preferences', { defaultAccountFilter: ACCOUNT_FILTER });

/**
 * Specs with no mutant of their own, and why (QA-01 R20.2 re-list). A corrupt
 * mutant needs a write the browser sends with a body field the server stores
 * and accepts changed; these have none of their own. Every e2e spec (in any
 * subfolder) must be in SPECS or here: a spec in neither list fails the check
 * (a new write could otherwise ship with no mutant), and so does an entry
 * whose file no longer exists or whose reason is blank.
 *
 * `writes` lists every write the spec has the server accept (a sign-in, the
 * Reports onboarding, a step-up), each key covered by a mutant elsewhere or
 * given the reason it cannot be. The declarations are checked on their own
 * here, and against the accepted writes CI recorded in its e2e runs by
 * `--writes <ledger>` (e2e/utils/write-ledger.ts): an accepted write or key
 * that is not declared fails, and so does a declared write never seen.
 */
const NOT_MUTATED = {
  'e2e/dashboard.spec.ts': { reason: 'read-only', writes: [LOGIN_FORM] },
  'e2e/investments.spec.ts': { reason: 'read-only (the add-holding dialog is opened, not saved)', writes: [LOGIN_FORM] },
  'e2e/reports.spec.ts': { reason: 'read-only once the Reports onboarding is dismissed', writes: [LOGIN_FORM, REPORTS_SKIP] },
  'e2e/completion-ah08-account-erasure.spec.ts': { reason: 'the erasure sends only the password, which is checked again and refused if changed; nothing it sends is stored',
    writes: [LOGIN_FORM, STEP_UP, w('POST', '/api/settings/account/delete', { password: REFUSED_IF_CHANGED })] },
  'e2e/completion-ah08-personal-export.spec.ts': { reason: 'the personal export POST has an empty body with no value to corrupt; the password is independently checked by step-up',
    writes: [LOGIN_FORM, STEP_UP, w('POST', '/api/settings/privacy/export', {})] },
  'e2e/completion-ah11-mfa-grace.spec.ts': { reason: 'sign-in and sign-out only; the grace is seeded in the database', writes: [LOGIN_FORM, LOGOUT] },
  'e2e/completion-c2-credentials.spec.ts': { reason: 'every write is a refusal by design (wrong step-up, wrong current password, wrong login), apart from its successful logins and step-up',
    writes: [LOGIN_FORM, STEP_UP] },
  'e2e/completion-new25-investment-tabs.spec.ts': { reason: 'read-only once the Reports onboarding is dismissed', writes: [LOGIN_FORM, REPORTS_SKIP] },
  'e2e/completion-new31-recap-history.spec.ts': { reason: 'browsing past recaps writes nothing, which it asserts; its setup saves two finished weeks',
    writes: [LOGIN_FORM, w('POST', '/api/weekly-recap/generate', { weekOf: 'picks which finished week is saved; the spec looks for its amount under that exact week' })] },
  'e2e/completion-new37-browser.spec.ts': { reason: 'read-only: data is seeded in the database; it reads the clipboard, the greeting, transfer labels and two CSV downloads, and its goal-wizard check asserts that nothing is sent',
    writes: [LOGIN_FORM] },
  'e2e/completion-r01.spec.ts': { reason: 'its device writes are a step-up password, refused if changed, and a revoke DELETE with no body; direct API writes use ledgerRequest and mounted writes use the protected browser ledger',
    writes: [LOGIN_FORM, STEP_UP, w('DELETE', /^\/api\/settings\/security\/sessions\/[^/]+$/, {})] },
  'e2e/completion-r04-recurring-lifecycle.spec.ts': { reason: 'pause and resume send no body; skip sends only occurrenceDate, which is never stored (a changed date is a no-op or a 409)', writes: [
    LOGIN_FORM,
    w('POST', /^\/api\/recurring\/[^/]+\/skip$/, { occurrenceDate: 'names the occurrence skipped and is never stored; a changed date is a no-op or a 409' }),
    w('POST', /^\/api\/recurring\/[^/]+\/pause$/, {}),
    w('POST', /^\/api\/recurring\/[^/]+\/resume$/, {}),
  ] },
  'e2e/completion-r04-recurring-upcoming.spec.ts': { reason: 'read-only; the rules are seeded in the database', writes: [LOGIN_FORM] },
  'e2e/completion-r18-controls.spec.ts': { reason: 'control inventory: its checks open and close controls; the only saves are the Reports onboarding, the Accounts owner filter it switches and resets, and Logout',
    writes: [LOGIN_FORM, REPORTS_SKIP, OWNER_FILTER, LOGOUT] },
  'e2e/completion-r18-layout.spec.ts': { reason: 'layout only, once the Reports onboarding is dismissed', writes: [LOGIN_FORM, REPORTS_SKIP] },
  'e2e/completion-ux-auth-copy.spec.ts': { reason: 'error copy: every write it sends, its logins included, is refused or fulfilled locally', writes: [] },
  'e2e/completion-ux-reports-layout.spec.ts': { reason: 'layout only, once the Reports onboarding is dismissed', writes: [LOGIN_FORM, REPORTS_SKIP] },
  'e2e/completion-ux01-public-pages.spec.ts': { reason: 'public pages, no writes', writes: [] },
  'e2e/production-limits.spec.ts': { reason: 'limiter refusals (429); the writes it counts are not accepted', writes: [LOGIN_FORM] },
  'e2e/production-mfa.spec.ts': { reason: 'its writes carry credentials, an MFA action selector, or no fields; a changed credential or a code for a different action cannot authorize the operation', writes: [
    LOGIN_FORM, STEP_UP,
    w('POST', '/api/settings/security/mfa/enable', {}),
    w('POST', '/api/settings/security/mfa/enable/confirm', { code: REFUSED_IF_CHANGED }),
    w('POST', '/api/settings/security/mfa/code', { purpose: 'binds the mailed code to disable or regenerate; either operation refuses a code issued for the other purpose' }),
    w('POST', '/api/settings/security/mfa/backup-codes/regenerate', { code: REFUSED_IF_CHANGED }),
    w('POST', '/api/settings/security/mfa/disable', { password: REFUSED_IF_CHANGED, code: REFUSED_IF_CHANGED }),
    w('POST', '/api/auth/mfa/verify', { code: REFUSED_IF_CHANGED }),
    w('POST', '/api/auth/mfa/resend', {}),
  ] },
  'e2e/completion-fin18-monthly-trends.spec.ts': { reason: 'the months it reads are seeded in the database; its one save is the Reports onboarding choice (Quick overview, then Save & Continue)',
    writes: [LOGIN_FORM, REPORTS_SAVE] },
  'e2e/runtime-production.spec.ts': { reason: 'reads TLS, HSTS, CSP, cookie flags and readiness from the running app; its only write is the sign-in',
    optIn: 'playwright.production-runtime.config.ts', writes: [LOGIN_FORM] },
};

/**
 * An entry with `optIn` runs only in that opt-in workflow (production-runtime.yml),
 * which records no write ledger, so the ledger check cannot see it run. Only
 * e2e/runtime-*.spec.ts may opt in: no config the recorded runs use (the smoke
 * list, completion-* and journey-*, production-*) matches that name, so a spec the
 * ordinary runs execute cannot opt out of the ledger check.
 */
const OPT_IN_SPEC = /^e2e\/runtime-[^/]+\.spec\.ts$/;
const OPT_IN_CONFIGS = ['playwright.production-runtime.config.ts'];

const profile = process.argv.includes('--profile') ? process.argv[process.argv.indexOf('--profile') + 1] : 'test';
if (profile !== 'test' && profile !== 'production') throw new Error(`unknown --profile ${profile}`);
/** `--writes <ledger>`: check the exempt specs' recorded writes instead of running mutants. */
const ledger = process.argv.includes('--writes') ? process.argv[process.argv.indexOf('--writes') + 1] : null;
if (process.argv.includes('--writes') && !ledger) throw new Error('--writes needs the ledger directory');
const selected = ledger ? [] : SPECS.filter((entry) => (entry.config === PRODUCTION) === (profile === 'production'));
const INVALID = 'mutation-invalid';
const KILLED_BY = 'mutation-killed-by';
const TARGET = 'mutation-target';
const REWRITE = 'mutation-rewrite';
/** Each spec's mutants write to their own output dir, so a later run cannot clear an earlier one's screenshots. */
const OUTPUT_ROOT = 'test-results/mutants';

/** An annotation's JSON description, or null when it is absent or not JSON. */
function parseNote(note) {
  if (!note?.description) return null;
  try { return JSON.parse(note.description); } catch { return null; }
}

function collectTests(suite, out = []) {
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      const annotations = [...(test.annotations ?? []), ...(test.results ?? []).flatMap((result) => result.annotations ?? [])];
      const find = (type) => annotations.find((note) => note.type === type);
      out.push({ title: spec.title, status: test.status, invalid: find(INVALID), killedBy: find(KILLED_BY),
        target: parseNote(find(TARGET)), rewrite: parseNote(find(REWRITE)) });
    }
  }
  for (const child of suite.suites ?? []) collectTests(child, out);
  return out;
}

function runMutants({ spec, config }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pfa-mutants-'));
  const reportFile = path.join(dir, 'report.json');
  const result = spawnSync(process.execPath, [
    path.join(root, 'scripts/run-protected-tests.mjs'), 'database', 'playwright', 'test',
    '--config', config, `--project=${MUTATION_PROJECT}`, '--grep', 'mutant:', '--retries=0', '--reporter=json',
    '--output', path.join(OUTPUT_ROOT, path.basename(spec, '.spec.ts')), spec,
  ], {
    cwd: root,
    env: { ...process.env, PFA_E2E_MUTATION: 'each-step', PW_REPORTER: 'json', PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  try {
    assertNormalExit(spec, result);
    let report;
    try {
      report = JSON.parse(readFileSync(reportFile, 'utf8'));
    } catch {
      throw new Error(`${spec}: Playwright produced no JSON report (exit ${result.status})`);
    }
    assertExitMatchesReport(spec, result.status, report);
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The child ran to completion: not killed by a signal, not failed to start,
 * and exited 0 (all passed) or 1 (some failed). A report left behind by a
 * child that was then killed is not trusted.
 */
function assertNormalExit(spec, result) {
  if (result.error) throw new Error(`${spec}: Playwright could not run: ${result.error.message}`);
  if (result.signal) throw new Error(`${spec}: Playwright was terminated by ${result.signal}`);
  if (result.status !== 0 && result.status !== 1) throw new Error(`${spec}: Playwright exited abnormally (status ${result.status})`);
}

/** Exit 1 exactly when the report has a failure; otherwise the report is not this run's. */
function assertExitMatchesReport(spec, status, report) {
  const failures = (report.stats?.unexpected ?? 0) + (report.stats?.flaky ?? 0) + (report.errors ?? []).length;
  if ((status === 1) !== (failures > 0)) {
    throw new Error(`${spec}: Playwright exited ${status} but its report has ${failures} failure(s); the report does not describe this run`);
  }
}

let failed = false;

// Every spec under e2e/, in any subfolder, by its full path from the repository root.
const onDisk = readdirSync(path.join(root, 'e2e'), { recursive: true })
  .map((name) => String(name).split(path.sep).join('/'))
  .filter((name) => name.endsWith('.spec.ts') && !name.split('/').includes('node_modules'))
  .map((name) => `e2e/${name}`);
const classified = [...SPECS.map((entry) => entry.spec), ...Object.keys(NOT_MUTATED)];
for (const [spec, entry] of Object.entries(NOT_MUTATED)) {
  if (typeof entry?.reason !== 'string' || entry.reason.trim() === '') {
    console.error(`NO REASON ${spec}: a NOT_MUTATED entry must say why the spec has no mutant`);
    failed = true;
  }
  if (entry?.optIn !== undefined && (!OPT_IN_SPEC.test(spec) || !OPT_IN_CONFIGS.includes(entry.optIn))) {
    console.error(`BAD OPT-IN ${spec}: only e2e/runtime-*.spec.ts may opt in, to one of ${OPT_IN_CONFIGS.join(', ')}`);
    failed = true;
  }
}
for (const error of [...declaredWriteErrors(NOT_MUTATED, SPECS), ...directWriteErrors(NOT_MUTATED, root)]) {
  console.error(error);
  failed = true;
}
for (const spec of onDisk.filter((name) => !classified.includes(name))) {
  console.error(`UNCLASSIFIED ${spec}: add it to SPECS with its mutant IDs, or to NOT_MUTATED with the reason it has none`);
  failed = true;
}
for (const spec of classified.filter((name) => !onDisk.includes(name))) {
  console.error(`STALE    ${spec}: listed but not on disk`);
  failed = true;
}
for (const spec of classified.filter((name, index) => classified.indexOf(name) !== index)) {
  console.error(`DUPLICATE ${spec}: listed more than once`);
  failed = true;
}
if (ledger) {
  const entries = readLedger(ledger);
  const errors = ledgerErrors(entries, NOT_MUTATED, classified, SPECS);
  for (const error of errors) console.error(error);
  if (errors.length > 0) failed = true;
  const writes = entries.filter((entry) => entry.kind === 'write' && Object.hasOwn(NOT_MUTATED, entry.spec)).length;
  console.log(`write ledger: ${entries.filter((entry) => entry.kind === 'ran').length} tests ran, ${writes} accepted writes in exempt specs checked`);
}

/** A manifest path as mutants.ts writes it: the string, or the RegExp's literal. */
const pathText = (pattern) => (typeof pattern === 'string' ? pattern : String(pattern));
/** One mutant's identity, as the manifest and the mutation-target annotation both spell it. */
const identity = ({ journey, step, method, path: pattern, field, bind }) =>
  JSON.stringify([journey, step, method, pathText(pattern), field, bind ?? null]);
for (const entry of selected) {
  const { spec } = entry;
  const report = runMutants(entry);
  if ((report.errors ?? []).length > 0) {
    console.error(`${spec}: Playwright reported ${report.errors.length} error(s) outside tests; mutants are not trustworthy.`);
    for (const error of report.errors) console.error(`  ${error.message?.split('\n')[0] ?? 'unknown error'}`);
    failed = true;
    continue;
  }
  const mutants = (report.suites ?? []).flatMap((suite) => collectTests(suite)).filter((test) => test.title.startsWith('mutant:'));
  if (mutants.length === 0) {
    console.error(`${spec}: no mutant tests were defined.`);
    failed = true;
    continue;
  }
  const expectedBy = new Map(entry.mutants.map((expected) => [identity(expected), expected]));
  const found = mutants.map((test) => (test.target ? identity(test.target) : `(no ${TARGET} annotation: ${test.title})`));
  const missing = [...expectedBy.keys()].filter((key) => !found.includes(key));
  const unexpected = found.filter((key, index) => !expectedBy.has(key) || found.indexOf(key) !== index);
  if (missing.length > 0 || unexpected.length > 0) {
    console.error(`${spec}: mutants do not match the manifest (journey, step, method, path, field)`);
    for (const key of missing) console.error(`  missing    ${key}`);
    for (const key of unexpected) console.error(`  unexpected ${key}`);
    failed = true;
  }
  for (const mutant of mutants) {
    const expected = mutant.target ? expectedBy.get(identity(mutant.target)) : undefined;
    if (mutant.invalid) {
      console.error(`INVALID  ${spec} > ${mutant.title}: ${mutant.invalid.description ?? 'mutation not applied'}`);
      failed = true;
      continue;
    }
    // "unexpected" = the mutant failed, which is the wanted outcome, but only
    // a failure the test attributed to the step's read-back counts.
    if (mutant.status === 'unexpected' && !mutant.killedBy) {
      console.error(`INVALID  ${spec} > ${mutant.title}: failed without read-back evidence (e.g. a timeout)`);
      failed = true;
      continue;
    }
    if (mutant.status === 'unexpected' && (!expected || !rewroteExpected(expected, mutant.rewrite, spec, NOT_MUTATED))) {
      console.error(`INVALID  ${spec} > ${mutant.title}: kill evidence must match the manifest's write and every credited exempt key set (rewrote ${JSON.stringify(mutant.rewrite)})`);
      failed = true;
      continue;
    }
    const isKilled = mutant.status === 'unexpected';
    console.log(`${isKilled ? `KILLED   (${mutant.killedBy.description})` : 'SURVIVED'} ${spec} > ${mutant.title} (${mutant.status})`);
    if (!isKilled) failed = true;
  }
}
if (failed) {
  console.error(ledger
    ? 'E2E exempt-write check FAILED: an exempt spec had a write accepted that its entry does not cover, or the ledger is incomplete.'
    : 'E2E mutation check FAILED: a mutant left its spec green, or the run was not valid.');
  process.exitCode = 1;
} else {
  console.log(ledger
    ? 'E2E exempt-write check passed: every write the exempt specs had accepted is declared and covered.'
    : 'E2E mutation check passed: every skipped or corrupted write turned its spec red.');
}
