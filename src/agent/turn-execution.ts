import { randomUUID } from 'node:crypto';
import { createAudiencePolicies } from '../core/audience-policy.js';
import type { AgentContentPart, AgentResult, AgentRunInput } from '../core/contracts.js';
import { OperationError } from '../failure.js';
import { logEvent, logFailure } from '../log.js';
import { hasCode } from '../record.js';
import { createActiveTurnStore, type ActiveTurn, type ActiveTurnStore } from './active-turn.js';
import { UncertainSubmission, type DshClient } from './client.js';
import { TurnDeadlineExceeded, withTurnDeadline } from './deadline.js';
import type { SessionFrame } from './events.js';
import type { SessionBinding } from './session-binding.js';
import { createTurnTracker } from './turn-tracker.js';

export interface TurnBudgets {
  ownerMs?: number;
  groupMs?: number;
  uncertainMs?: number;
  reconciliationMs?: number;
  historyMs?: number;
}

const DEFAULT_TURN_BUDGET_MS: Record<AgentRunInput['audience'], number> = {owner: 15 * 60_000, group: 2 * 60_000};
const defaultPolicies = createAudiencePolicies({issue: () => '', revoke: () => false});
const UNCERTAIN_BUDGET_MS = 30_000;
const RECONCILIATION_MS = 5_000;
const HISTORY_MS = 2_000;

export function watchTurn(record: ActiveTurn) {
  const result = Promise.withResolvers<AgentResult>();
  const lifetime = new AbortController();
  const tracker = createTurnTracker(record.requestId);
  let outcome: AgentResult | undefined;

  function settle(value: AgentResult): void {
    if (outcome) return;
    outcome = value;
    lifetime.abort();
    result.resolve(value);
  }

  return {
    record, result: result.promise, signal: lifetime.signal,
    get started() { return tracker.started; },
    get outcome() { return outcome; },
    settle,
    observe(frame: SessionFrame) {
      if (outcome || frame.sessionId !== record.sessionId) return;
      const ended = tracker.observe(frame);
      if (ended) {
        const reason = ended.reason === 'completed' ? 'completed' : ended.reason === 'error' ? 'error' : 'cancelled';
        settle({reason, text: ended.text});
      }
    },
    dispose() { lifetime.abort(); },
  };
}

type PendingTurn = ReturnType<typeof watchTurn>;
type TurnClient = Pick<DshClient, 'confirmSession' | 'prompt' | 'readSessionEvents' | 'findQueuedItem' | 'removeQueuedItem'>;

export function discardTurnRecord(activeTurns: Pick<ActiveTurnStore, 'clear'>, requestId: string): Promise<boolean | void> {
  return activeTurns.clear(requestId).catch(error => logFailure('error', 'turn_record_cleanup_failed', 'clear_active_turn', error));
}

export class TurnExecution {
  private readonly turnBudgets: Record<AgentRunInput['audience'], number>;
  private readonly uncertainMs: number;
  private readonly reconciliationMs: number;
  private readonly historyMs: number;

  constructor(
    private readonly client: TurnClient,
    private readonly binding: Pick<SessionBinding, 'bind'>,
    private readonly activeTurns: Pick<ActiveTurnStore, 'save' | 'clear'> = createActiveTurnStore(),
    budgets: TurnBudgets = {},
  ) {
    this.turnBudgets = {
      owner: budgets.ownerMs ?? DEFAULT_TURN_BUDGET_MS.owner,
      group: budgets.groupMs ?? DEFAULT_TURN_BUDGET_MS.group,
    };
    this.uncertainMs = budgets.uncertainMs ?? UNCERTAIN_BUDGET_MS;
    this.reconciliationMs = budgets.reconciliationMs ?? RECONCILIATION_MS;
    this.historyMs = budgets.historyMs ?? HISTORY_MS;
  }

  async run(input: AgentRunInput, replyTicket: string | undefined, activate: (turn: PendingTurn) => void): Promise<AgentResult> {
    let recordToDiscard: string | undefined;
    const discard = () => {
      if (recordToDiscard) void discardTurnRecord(this.activeTurns, recordToDiscard);
      recordToDiscard = undefined;
    };
    const policy = defaultPolicies[input.audience];
    try {
      return await this.execute(this.turnBudgets[input.audience], async signal => {
        const {sessionId, handoff} = await this.binding.bind(input.conversationId, signal);
        signal.throwIfAborted();
        const content = policy.wrapPrompt(input.content, handoff ?? '', replyTicket, input.promptRoute);
        const record = {sessionId, conversationId: input.conversationId, requestId: randomUUID()};
        if (policy.persistRetry) {
          recordToDiscard = record.requestId;
          await this.activeTurns.save({...record, retryContent: content}, signal);
          signal.throwIfAborted();
        }
        const turn = watchTurn(record);
        activate(turn);
        return {turn, content};
      }, discard);
    } finally {
      discard();
    }
  }

  retry(turn: PendingTurn, content: AgentContentPart[]): Promise<AgentResult> {
    return this.execute(this.uncertainMs, async signal => {
      const claimed = await this.activeTurns.clear(turn.record.requestId, signal);
      if (!claimed) throw new OperationError('claim_turn_retry', 'invalid_state');
      if (!turn.outcome) await this.client.confirmSession(turn.record.sessionId, signal);
      signal.throwIfAborted();
      if (!turn.outcome) logEvent('info', 'dsh_owner_turn_retried', 'retry_turn');
      return {turn, content};
    }, () => {});
  }

  private async execute(budgetMs: number, prepare: (signal: AbortSignal) => Promise<{turn: PendingTurn; content: AgentContentPart[]}>,
    onAcknowledged: () => void): Promise<AgentResult> {
    let deadline = performance.now() + budgetMs;
    let turn: PendingTurn | undefined;
    try {
      return await withTurnDeadline(deadline - this.reconciliationMs, async signal => {
        const prepared = await prepare(signal);
        signal.throwIfAborted();
        const pending = turn = prepared.turn;
        if (pending.outcome) return pending.outcome;
        const {sessionId, requestId} = pending.record;
        try {
          const command = await this.client.prompt(sessionId, prepared.content, requestId, signal);
          signal.throwIfAborted();
          onAcknowledged();
          if (command !== undefined) pending.settle({reason: 'completed', text: command});
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof UncertainSubmission)) throw error;
          logFailure('warn', 'dsh_submission_uncertain', 'submit_prompt', error);
          deadline = Math.min(deadline, performance.now() + this.uncertainMs);
          return withTurnDeadline(deadline - this.reconciliationMs, () => pending.result);
        }
        return pending.result;
      });
    } catch (error) {
      if (!(error instanceof TurnDeadlineExceeded)) throw error;
      const pending = turn;
      if (pending) {
        if (pending.outcome) return pending.outcome;
        try {
          const result = await withTurnDeadline(deadline, signal => Promise.race([
            pending.result, this.reconcile(pending, deadline, signal),
          ]));
          return this.finishTimeout(pending, pending.outcome ?? result);
        } catch (reconciliationError) {
          if (!(reconciliationError instanceof TurnDeadlineExceeded)) throw reconciliationError;
        }
      }
      return this.finishTimeout(pending, pending?.outcome ?? {
        reason: 'timed_out', queue: pending ? 'unknown' : 'not_submitted',
      });
    }
  }

  private async reconcile(turn: PendingTurn, deadline: number, signal: AbortSignal): Promise<AgentResult> {
    const {sessionId, requestId} = turn.record;
    try {
      const snapshot = await withTurnDeadline(Math.min(deadline, performance.now() + this.historyMs),
        historySignal => this.client.readSessionEvents(sessionId, AbortSignal.any([historySignal, signal])));
      if (!signal.aborted) turn.observe(snapshot);
    } catch (error) {
      if (!signal.aborted) logFailure('warn', 'turn_history_check_failed', 'read_session_events', error);
    }
    signal.throwIfAborted();
    if (turn.outcome) return turn.outcome;

    try {
      const item = await this.client.findQueuedItem(sessionId, requestId, signal);
      signal.throwIfAborted();
      if (turn.outcome) return turn.outcome;
      if (item) {
        await this.client.removeQueuedItem(sessionId, item, signal);
        signal.throwIfAborted();
        return turn.outcome ?? {reason: 'timed_out', queue: 'removed'};
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!hasCode(error, 'session/queue-item-not-found')) {
        logFailure('warn', 'turn_queue_cleanup_failed', 'remove_queued_request', error);
      }
    }
    return turn.outcome ?? {reason: 'timed_out', queue: 'unknown'};
  }

  private finishTimeout(turn: PendingTurn | undefined, result: AgentResult): AgentResult {
    if (result.reason === 'timed_out') {
      turn?.settle(result);
      const event = result.queue === 'removed' ? 'turn_timed_out_queue_removed'
        : result.queue === 'not_submitted' ? 'turn_timed_out_before_submission' : 'turn_timed_out';
      logEvent('warn', event, 'wait_for_turn', 'timeout');
    }
    return result;
  }
}
