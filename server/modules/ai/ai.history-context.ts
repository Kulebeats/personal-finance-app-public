/**
 * OPEN-3: prior conversation turns replayed as model context.
 *
 * Extracted from `ai.service.ts` (Rule 2 LOC burn-down); behaviour unchanged.
 *
 * @module ai/ai.history-context
 */

import { logger } from '../../utils/logger';
import type { AIConversationService } from './ai.conversation.service';
import { buildSystemPrompt } from './ai.tool-definitions';
import { aiTracking } from './ai.tracking';
import {
  estimateTokens,
  getContextMaxMessages,
  selectHistoryTurns,
  type HistorySelection
} from './ai.guardrails';

/**
 * OPEN-3: load prior turns to replay as model context.
 *
 * Security posture (this is the only path that widens what leaves the
 * household boundary, so it is deliberately fail-closed):
 *
 * - No `conversationId` supplied → no history. A caller cannot get context
 *   they did not explicitly thread.
 * - `aiConversationService.get` is scoped to (household, user) and throws
 *   NotFoundError for an absent OR cross-tenant id, so a foreign
 *   conversation id yields ZERO history rather than another household's
 *   messages.
 * - Any load failure degrades to no history; it never fails the request and
 *   never falls back to an unscoped read.
 *
 * Consent is enforced upstream (`requireAIConsent` middleware) — a revoked
 * household never reaches `processQuery` at all, so no history is loaded or
 * sent.
 */
export async function loadHistoryForContext(
  conversationService: AIConversationService,
  params: {
    householdId: string;
    userId: string;
    conversationId?: string;
    currentMessage: string;
    tokenBudget: number;
  }
): Promise<HistorySelection> {
  const empty: HistorySelection = {
    turns: [],
    historyTokens: 0,
    dropped: []
  };

  const { householdId, userId, conversationId } = params;
  if (!conversationId) {
    return empty;
  }

  const maxMessages = getContextMaxMessages();
  if (maxMessages <= 0) {
    return empty;
  }

  let messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  try {
    const conversation = await conversationService.get({
      householdId,
      userId,
      conversationId
    });
    messages = conversation.messages.map(message => ({
      role: message.role,
      content: message.content
    }));
  } catch (error) {
    // NotFoundError covers "does not exist" AND "belongs to someone else".
    // Either way: no context, request proceeds single-turn.
    logger.warn('AI context history unavailable; proceeding without it', {
      householdId,
      userId,
      conversationId,
      error
    });
    return empty;
  }

  // The current message + system prompt are reserved FIRST and are never
  // trimmable, which is what guarantees the current message always survives.
  const reservedTokens =
    estimateTokens(params.currentMessage) + estimateTokens(buildSystemPrompt());

  const selection = selectHistoryTurns({
    messages,
    reservedTokens,
    tokenBudget: params.tokenBudget,
    maxMessages
  });

  if (selection.dropped.length > 0) {
    const injectionDrops = selection.dropped.filter(
      drop => drop.reason === 'injection'
    );

    if (injectionDrops.length > 0) {
      logger.warn('AI history messages dropped by injection re-scan', {
        householdId,
        userId,
        conversationId,
        droppedCount: injectionDrops.length,
        ruleIds: injectionDrops.map(drop => drop.ruleId ?? 'unknown_rule')
      });

      for (const drop of injectionDrops) {
        aiTracking.trackPromptInjectionBlocked({
          householdId,
          userId,
          ruleId: `history_replay:${drop.ruleId ?? 'unknown_rule'}`,
          messageLength: 0
        });
      }
    }

    const budgetDrops = selection.dropped.length - injectionDrops.length;
    if (budgetDrops > 0) {
      logger.debug('AI history messages trimmed for token budget', {
        householdId,
        userId,
        conversationId,
        droppedCount: budgetDrops,
        historyTokens: selection.historyTokens
      });
    }
  }

  return selection;
}
