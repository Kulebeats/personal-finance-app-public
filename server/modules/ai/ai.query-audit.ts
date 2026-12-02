/**
 * FIX AI-AUDIT-001: the details of an answered AI query's audit row.
 *
 * Extracted from `ai.service.ts` (Rule 2 LOC burn-down); the fields, their
 * order and their sources are unchanged.
 *
 * @module ai/ai.query-audit
 */

import type { HistorySelection } from './ai.guardrails';
import { redactionAuditCounts, type OutboundRedaction } from './ai.outbound-redaction';
import { buildProviderAuditDetails } from './ai.provenance';
import type { ChatRunOutcome } from './ai.provider-orchestrator';
import type { ResponseProvenance } from './ai.types';

export interface QueryAuditInput {
  /** The hardened user message. */
  query: string;
  outcome: ChatRunOutcome;
  toolsUsed: string[];
  tokenBudget: number;
  promptHardened: boolean;
  /** History that actually left the household on this request, post-trim. */
  sentHistory: HistorySelection;
  provenance: ResponseProvenance;
  executionTimeMs: number;
  usedGemini: boolean;
  ledgerAudit: Record<string, unknown>;
  cancelled: boolean;
  outbound: OutboundRedaction;
}

export function buildQueryAuditDetails(input: QueryAuditInput): Record<string, unknown> {
  const { outcome, sentHistory, outbound } = input;
  return {
    query: input.query.substring(0, 200), // Truncate for audit log
    tools_used: input.toolsUsed,
    response_summary: outcome.reply.substring(0, 200),
    token_count: outcome.tokenCount,
    token_budget: input.tokenBudget,
    prompt_hardened: input.promptHardened,
    // OPEN-3 / Rule 9: exactly how much prior context left the household
    // boundary on this request, post-trim.
    context_messages: sentHistory.turns.length,
    context_tokens: sentHistory.historyTokens,
    context_dropped_injection: sentHistory.dropped.filter(
      drop => drop.reason === 'injection'
    ).length,
    context_dropped_budget: sentHistory.dropped.filter(
      drop => drop.reason === 'budget'
    ).length,
    provenance: input.provenance,
    execution_time_ms: input.executionTimeMs,
    // From the real sanitiser result of this run, never a constant.
    data_sanitized: outcome.dataSanitized,
    // Provenance of THIS reply, not whether a key is configured.
    used_gemini: input.usedGemini,
    // A failed attempt still transmitted the message to the processor,
    // so DPA review can see egress happened even when the answer did not
    // come from the provider.
    provider_attempted: outcome.transmissionAttempted,
    provider_error: outcome.failureCategory ?? undefined,
    ...buildProviderAuditDetails(outcome),
    ...input.ledgerAudit,
    cancelled: input.cancelled,
    outbound_redacted: outbound.redacted,
    ...(outbound.redacted ? { outbound_redactions: redactionAuditCounts(outbound.counts) } : {})
  };
}
