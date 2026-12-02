/**
 * AI tool execution: validate the model's tool args, read the raw result from
 * the analytics layer, sanitise it and cache the sanitised copy.
 *
 * Extracted from `ai.service.ts` (Rule 2 LOC burn-down); behaviour unchanged.
 * `AIService.executeToolWithArgs` delegates here with its own analytics service.
 *
 * @module ai/ai.tool-execution
 */

import { logger } from '../../utils/logger';
import type { AIAnalyticsService } from './ai.analytics.service';
import { aiCache } from './ai.cache';
import type { DisplayNames } from './ai.display-reply';
import { sanitizeToolResult } from './ai.sanitizer';
import {
  validateToolArgs,
  spendingByCategoryArgsSchema,
  recentTransactionsArgsSchema,
  upcomingRecurringArgsSchema,
  merchantSpendingArgsSchema,
  categoryTrendsArgsSchema,
  monthlySummaryArgsSchema,
  transactionSearchArgsSchema,
  cashFlowArgsSchema
} from './ai.validation';
import type { QueryContext, ToolResult } from './ai.types';

/**
 * Execute a tool with specific arguments from Gemini.
 * FIX AI-DATA-001: Sanitizes data before returning.
 * Uses caching for cacheable tools.
 */
export async function executeToolWithArgs(
  analyticsService: AIAnalyticsService,
  toolName: string,
  args: Record<string, unknown>,
  context: QueryContext,
  displayNames?: DisplayNames
): Promise<ToolResult> {
  try {
    // SCP-314: Gemini is untrusted. Validate its tool args with the tool's
    // Zod schema BEFORE they reach any SQL filter (ILIKE / gte / lte / eq) or
    // the cache key. On failure, reject cleanly with a model-visible error and
    // run no query - never cast raw model args into a filter.
    const validation = validateToolArgs(toolName, args);
    if (!validation.ok) {
      logger.warn('AI tool args rejected by validation', {
        toolName,
        householdId: context.householdId,
        reason: validation.error
      });

      return {
        success: false,
        error: validation.error
      };
    }

    const validatedArgs = validation.args;

    // Check cache first for cacheable tools (L1 in-process + L2 Redis).
    // Cache stores minimized results. The provider prompt also redacts label identifiers.
    // Key off the VALIDATED args so cache identity matches what is queried.
    if (aiCache.isCacheable(toolName)) {
      const cacheKey = aiCache.generateKey(context, toolName, validatedArgs);
      const cachedResult = await aiCache.getAsync<unknown>(cacheKey);

      if (cachedResult !== null) {
        logger.debug('Tool result from cache', {
          toolName,
          householdId: context.householdId
        });

        return {
          success: true,
          data: cachedResult,
          sanitized: true
        };
      }
    }

    // Fetch the RAW result from the analytics layer using ONLY validated args.
    // This still contains internal identifiers and raw names and MUST NOT be
    // forwarded as-is (the sanitizer below handles egress; SCP-313).
    const rawData = await fetchToolData(analyticsService, toolName, validatedArgs, context);
    if (rawData === undefined) {
      return {
        success: false,
        error: `Unknown tool: ${toolName}`
      };
    }

    // SCP-313: The central sanitizer minimizes the result for local use and
    // the provider prompt. Fail closed if the tool has no sanitizer.
    const sanitizedOutput = sanitizeToolResult(toolName, rawData, context.currency);

    if (!sanitizedOutput.sanitized) {
      logger.error('AI tool result has no sanitizer - data withheld', {
        toolName,
        householdId: context.householdId
      });

      return {
        success: false,
        error: `No sanitizer registered for tool: ${toolName}`,
        sanitized: false
      };
    }

    const data = sanitizedOutput.data;
    displayNames?.record(toolName, rawData);

    // Cache the SANITIZED result for cacheable tools (writes L1 + L2 Redis).
    if (aiCache.isCacheable(toolName)) {
      const cacheKey = aiCache.generateKey(context, toolName, validatedArgs);
      await aiCache.setAsync(cacheKey, data);
    }

    logger.debug('Tool executed', {
      toolName,
      householdId: context.householdId,
      sanitized: sanitizedOutput.sanitized,
      args: validatedArgs,
      cached: aiCache.isCacheable(toolName)
    });

    return {
      success: true,
      data,
      sanitized: sanitizedOutput.sanitized
    };
  } catch (error) {
    logger.error('Tool execution failed', {
      toolName,
      error,
      context,
      args
    });

    return {
      success: false,
      error: error instanceof Error ? error.message : 'Tool execution failed'
    };
  }
}

/**
 * Fetch the RAW (unsanitized) result for a tool from the analytics layer.
 *
 * SCP-314: `args` arrives ALREADY validated by `validateToolArgs` in
 * `executeToolWithArgs`. Each branch re-parses with the tool's own Zod schema
 * to obtain fully typed, defaulted values WITHOUT casting raw model input into
 * a query filter. The re-parse cannot fail here (same schema already passed),
 * but it is what gives each value its narrow type at zero risk.
 *
 * This method ONLY queries data; it never forwards anything externally. Its
 * output is always passed through the central sanitizer by the caller before
 * it can reach the Gemini prompt (SCP-313). Returns `undefined` for an
 * unknown tool so the caller can surface a clear error.
 */
async function fetchToolData(
  analyticsService: AIAnalyticsService,
  toolName: string,
  args: Record<string, unknown>,
  context: QueryContext
): Promise<unknown> {
  switch (toolName) {
    case 'get_spending_by_category': {
      const { period } = spendingByCategoryArgsSchema.parse(args);
      return analyticsService.getSpendingByCategory(context, period);
    }

    case 'get_goals_status':
      return analyticsService.getGoalsStatus(context);

    case 'get_recent_transactions': {
      const { limit } = recentTransactionsArgsSchema.parse(args);
      return analyticsService.getRecentTransactions(context, limit);
    }

    case 'get_upcoming_recurring': {
      const { days } = upcomingRecurringArgsSchema.parse(args);
      return analyticsService.getUpcomingRecurring(context, days);
    }

    case 'get_budget_status':
      return analyticsService.getBudgetStatus(context);

    case 'get_account_balances':
      return analyticsService.getAccountBalances(context);

    case 'get_merchant_spending': {
      const { period, limit } = merchantSpendingArgsSchema.parse(args);
      return analyticsService.getMerchantSpending(context, period, limit);
    }

    case 'get_category_trends': {
      const { months, categoryId } = categoryTrendsArgsSchema.parse(args);
      return analyticsService.getCategoryTrends(context, months, categoryId);
    }

    case 'get_monthly_summary': {
      const { month } = monthlySummaryArgsSchema.parse(args);
      return analyticsService.getMonthlySummary(context, month);
    }

    case 'get_transaction_search': {
      const search = transactionSearchArgsSchema.parse(args);
      return analyticsService.searchTransactions(context, {
        text: search.text,
        categoryId: search.categoryId,
        merchantId: search.merchantId,
        dateFrom: search.dateFrom,
        dateTo: search.dateTo,
        minAmount: search.minAmount,
        maxAmount: search.maxAmount,
        limit: search.limit
      });
    }

    case 'get_goal_assignments':
      return analyticsService.getGoalAssignments(context);

    case 'get_cash_flow': {
      const { months: cashFlowMonths } = cashFlowArgsSchema.parse(args);
      return analyticsService.getCashFlow(context, cashFlowMonths);
    }

    default:
      return undefined;
  }
}
