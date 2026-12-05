import { randomUUID } from 'node:crypto';
import type { AgentResult, ChatMessage } from '../core/contracts.js';
import { OperationError } from '../failure.js';
import { logEvent, logFailure } from '../log.js';
import { attachHandoff } from '../persona/handoff.js';
import { hasCode } from '../record.js';
import { createActiveTurnStore, type ActiveTurn, type ActiveTurnStore } from './active-turn.js';
import { UncertainSubmission, type DshClient } from './client.js';
import { TurnDeadlineExceeded, withTurnDeadline } from './deadline.js';
import type { SessionFrame } from './events.js';
import type { SessionBinding } from './session-binding.js';
import { createTurnTracker } from './turn-tracker.js';

const TURN_BUDGET_MS: Record<ChatMessage['audience'], number> = {owner: 15 * 60_000, group: 2 * 60_000};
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
  constructor(
    private readonly client: TurnClient,
    private readonly binding: Pick<SessionBinding, 'bind'>,
    private readonly activeTurns: Pick<ActiveTurnStore, 'save' | 'clear'> = createActiveTurnStore(),
  ) {}

  async run(message: ChatMessage, replyTicket: string | undefined, activate: (turn: PendingTurn) => void): Promise<AgentResult> {
    let recordToDiscard: string | undefined;
    const discard = () => {
      if (recordToDiscard) void discardTurnRecord(this.activeTurns, recordToDiscard);
      recordToDiscard = undefined;
    };
    try {
      return await this.execute(TURN_BUDGET_MS[message.audience], async signal => {
        const {sessionId, handoff} = await this.binding.bind(message.conversationId, signal);
        signal.throwIfAborted();
        const text = attachHandoff(replyTicket ? '请用 qq_send_message 回复，凭据为 ' + replyTicket + '\n群消息：' + message.text
          : message.text, handoff ?? '');
        const record = {sessionId, conversationId: message.conversationId, requestId: randomUUID()};
        if (message.audience === 'owner') {
          recordToDiscard = record.requestId;
          await this.activeTurns.save({...record, retryText: text}, signal);
          signal.throwIfAborted();
        }
        const turn = watchTurn(record);
        activate(turn);
        return {turn, text};
      }, discard);
    } finally {
      discard();
    }
  }

  retry(turn: PendingTurn, text: string): Promise<AgentResult> {
    return this.execute(UNCERTAIN_BUDGET_MS, async signal => {
      const claimed = await this.activeTurns.clear(turn.record.requestId, signal);
      if (!claimed) throw new OperationError('claim_turn_retry', 'invalid_state');
      if (!turn.outcome) await this.client.confirmSession(turn.record.sessionId, signal);
      signal.throwIfAborted();
      if (!turn.outcome) logEvent('info', 'dsh_owner_turn_retried', 'retry_turn');
      return {turn, text};
    }, () => {});
  }

  private async execute(budgetMs: number, prepare: (signal: AbortSignal) => Promise<{turn: PendingTurn; text: string}>,
    onAcknowledged: () => void): Promise<AgentResult> {
    let deadline = performance.now() + budgetMs;
    let turn: PendingTurn | undefined;
    try {
      return await withTurnDeadline(deadline - RECONCILIATION_MS, async signal => {
        const prepared = await prepare(signal);
        signal.throwIfAborted();
        const pending = turn = prepared.turn;
        if (pending.outcome) return pending.outcome;
        const {sessionId, requestId} = pending.record;
        try {
          const command = await this.client.prompt(sessionId, prepared.text, requestId, signal);
          signal.throwIfAborted();
          onAcknowledged();
          if (command !== undefined) pending.settle({reason: 'completed', text: command});
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof UncertainSubmission)) throw error;
          logFailure('warn', 'dsh_submission_uncertain', 'submit_prompt', error);
          deadline = Math.min(deadline, performance.now() + UNCERTAIN_BUDGET_MS);
          return withTurnDeadline(deadline - RECONCILIATION_MS, () => pending.result);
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
      const snapshot = await withTurnDeadline(Math.min(deadline, performance.now() + HISTORY_MS),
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
