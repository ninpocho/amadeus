import type {
  AgentHarness,
  AgentInteraction,
  AgentResult,
  AgentRunInput,
  HarnessRecoveryState,
  HarnessStatus,
} from '../core/contracts.js';
import { OperationError } from '../failure.js';
import { logFailure } from '../log.js';
import { createActiveTurnStore, resolveRetryContent, type ActiveTurnStore } from './active-turn.js';
import type { DshClient } from './client.js';
import type { DshEvent, DshEventStream } from './event-stream.js';
import type { Interaction } from './events.js';
import { ownerRequest } from './interaction.js';
import type { SessionBinding } from './session-binding.js';
import { discardTurnRecord, TurnExecution, watchTurn, type TurnBudgets } from './turn-execution.js';

export type RecoveryState = HarnessRecoveryState;
export type DshStatus = HarnessStatus;

interface ControlEvents {
  offer(request: AgentInteraction): void;
  clear(): void;
}

type PendingTurn = ReturnType<typeof watchTurn>;

type AgentClient = Pick<
  DshClient,
  'confirmSession' | 'prompt' | 'readSessionEvents' | 'findQueuedItem' | 'removeQueuedItem' | 'respond'
>;
type AgentStream = Pick<DshEventStream, 'follow' | 'listen'>;
type AgentBinding = Pick<SessionBinding, 'bind' | 'ownsPrivateSession'>;

export class DshAgent implements AgentHarness {
  private active?: PendingTurn;
  private running = false;
  private interactions = Promise.resolve();
  private interactionConnection = new AbortController();
  private lifecycleSignal?: AbortSignal;
  private readonly execution: TurnExecution;

  constructor(
    private readonly client: AgentClient,
    private readonly events: AgentStream,
    private readonly binding: AgentBinding,
    private readonly controls: ControlEvents,
    private readonly activeTurns: ActiveTurnStore = createActiveTurnStore(),
    budgets?: TurnBudgets,
  ) {
    this.execution = new TurnExecution(client, binding, activeTurns, budgets);
  }

  async start(report: (status: HarnessStatus) => void,
    deliverRecovered: (destination: string, result: AgentResult) => Promise<void>, signal: AbortSignal): Promise<void> {
    this.lifecycleSignal = signal;
    signal.addEventListener('abort', () => {
      this.interactionConnection.abort();
      this.interactionConnection = new AbortController();
      this.finish();
    }, {once: true});
    const record = await this.activeTurns.read().catch(error => {
      logFailure('error', 'turn_recovery_read_failed', 'read_active_turn', error);
    });
    signal.throwIfAborted();
    const retryContent = record ? resolveRetryContent(record) : undefined;
    const retry = record && retryContent && this.binding.ownsPrivateSession(record.conversationId, record.sessionId)
      ? {turn: watchTurn(record), content: retryContent} : undefined;
    if (record && !retry) await discardTurnRecord(this.activeTurns, record.requestId);
    let recovery: RecoveryState = retry ? 'retrying' : 'idle';
    let connected = false;
    const ready = Promise.withResolvers<void>();
    const publish = () => report({connected, recovery});
    if (retry) {
      this.active = retry.turn;
      this.events.follow(retry.turn.record.sessionId);
      void ready.promise.then(async () => {
        if (signal.aborted) return;
        let result: AgentResult;
        try {
          result = await this.execution.retry(retry.turn, retry.content, signal);
        } finally {
          this.finish();
          recovery = 'idle';
          publish();
        }
        if (!signal.aborted) await deliverRecovered(retry.turn.record.conversationId, result);
      }).catch(error => {
        if (!signal.aborted) logFailure('warn', 'turn_recovery_failed', 'retry_turn', error);
      });
    }
    publish();
    void this.events.listen(frame => this.handle(frame), isConnected => {
      connected = isConnected;
      if (connected) ready.resolve();
      else {
        this.interactionConnection.abort();
        this.interactionConnection = new AbortController();
        this.controls.clear();
      }
      publish();
    }, signal).catch(error => {
      logFailure('error', 'dsh_event_loop_failed', 'read_event_stream', error);
    });
  }

  async run(input: AgentRunInput, replyTicket?: string, signal?: AbortSignal): Promise<AgentResult> {
    if (this.running || this.active) throw new OperationError('start_turn', 'invalid_state');
    const combinedSignal = this.lifecycleSignal && signal
      ? AbortSignal.any([this.lifecycleSignal, signal])
      : signal ?? this.lifecycleSignal;
    combinedSignal?.throwIfAborted();
    this.running = true;
    try {
      return await this.execution.run(input, replyTicket, turn => { this.active = turn; }, combinedSignal);
    } finally {
      this.finish();
      this.running = false;
    }
  }

  private finish(): void {
    this.active?.dispose();
    this.active = undefined;
    this.controls.clear();
  }

  private handle(frame: DshEvent): void {
    const turn = this.active;
    if (!turn || frame.sessionId !== turn.record.sessionId || turn.outcome) return;
    if (frame.type === 'session/missing') {
      turn.settle({text: '', reason: 'error'});
    } else if (frame.type === 'approval/requested' || frame.type === 'question/requested') {
      if (!turn.started || !this.binding.ownsPrivateSession(turn.record.conversationId, frame.sessionId)) return;
      const signal = AbortSignal.any([turn.signal, this.interactionConnection.signal]);
      this.interactions = this.interactions.then(() => this.offerInteraction(frame, signal)).catch(error => {
        if (!signal.aborted) logFailure('warn', 'owner_interaction_check_failed', 'confirm_session', error);
      });
    } else {
      turn.observe(frame);
    }
  }

  private async offerInteraction(frame: Interaction, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await this.client.confirmSession(frame.sessionId, signal);
    if (signal.aborted) return;
    this.controls.offer(ownerRequest(frame, value => this.client.respond(frame.clientId, frame.eventId, value, signal)));
  }
}
