import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { presetFor, type Config } from '../config.js';
import type { AgentInteraction, AgentPort, AgentResult, ChatMessage } from '../core/contracts.js';
import { hasCode } from '../record.js';
import { DshClient, UncertainSubmission, type DshEvent } from './client.js';
import { createTurnTracker } from './events.js';
import { ownerRequest } from './interaction.js';
import { clearActiveTurn, readActiveTurn, saveActiveTurn, type ActiveTurn } from './active-turn.js';
import type { SessionRegistry } from './session-registry.js';
import { withTurnDeadline, type RecoveryState } from './turn-recovery.js';
import { failureReason, OperationError, type FailureReason } from '../failure.js';
import { logEvent, logFailure } from '../log.js';

export interface DshStatus {
  connected: boolean;
  recovery: RecoveryState;
}

function watch(record: ActiveTurn) {
  const result = Promise.withResolvers<AgentResult>();
  let settled = false;
  return {
    record, result: result.promise, tracker: createTurnTracker(record.requestId),
    get settled() { return settled; },
    settle(outcome: AgentResult) {
      settled = true;
      result.resolve(outcome);
    },
  };
}

type PendingTurn = ReturnType<typeof watch>;

interface ControlEvents {
  offer(request: AgentInteraction): void;
  clear(): void;
}

export class DshAgent implements AgentPort {
  private active?: PendingTurn;
  private connected = false;

  constructor(private readonly client: DshClient, private readonly config: Config,
    private readonly sessions: SessionRegistry, private readonly controls: ControlEvents) {}

  async start(report: (status: DshStatus) => void,
    deliverRecovered: (destination: string, result: AgentResult) => Promise<void>): Promise<void> {
    const record = await readActiveTurn().catch(error => {
      logFailure('error', 'turn_recovery_read_failed', 'read_active_turn', error);
    });
    const ready = Promise.withResolvers<void>();
    const publish = () => {
      report({connected: this.connected, recovery: recovering ? 'retrying' : 'idle'});
      if (this.connected) ready.resolve();
    };
    const retryText = record && this.config.ownerAllowed && record.conversationId === 'private:' + this.config.owner &&
      this.sessions.get(record.conversationId)?.id === record.sessionId ? record.retryText : undefined;
    let recovering = Boolean(retryText);
    if (record && retryText) {
      const pending = this.active = watch({sessionId: record.sessionId, conversationId: record.conversationId,
        requestId: record.requestId});
      this.client.follow(record.sessionId);
      void ready.promise.then(async () => {
        let result: AgentResult;
        try {
          result = await this.retry(pending, retryText);
        } finally {
          this.finish();
          recovering = false;
          publish();
        }
        await deliverRecovered(record.conversationId, result);
      }).catch(error => logFailure('warn', 'turn_recovery_failed', 'retry_turn', error));
    } else if (record) {
      await this.discardActiveRecord();
    }
    publish();
    void this.listen(publish);
  }

  async run(message: ChatMessage, replyTicket?: string): Promise<AgentResult> {
    if (this.active) throw new OperationError('start_turn', 'invalid_state');
    const sessionId = await this.bind(message.conversationId);
    const record = {sessionId, conversationId: message.conversationId, requestId: randomUUID()};
    const keepForRetry = message.audience === 'owner';
    if (keepForRetry) await saveActiveTurn({...record, retryText: message.text});
    const pending = this.active = watch(record);
    const prompt = replyTicket ? '请用 qq_send_message 回复，凭据为 ' + replyTicket + '\n群消息：' + message.text : message.text;
    try {
      try {
        await this.submit(pending, prompt);
      } catch (error) {
        if (!(error instanceof UncertainSubmission)) throw error;
        logFailure('warn', 'dsh_submission_uncertain', 'submit_prompt', error);
        return await withTurnDeadline(() => pending.result);
      } finally {
        if (keepForRetry) await this.discardActiveRecord();
      }
      return await pending.result;
    } finally {
      this.finish();
    }
  }

  private async retry(pending: PendingTurn, text: string): Promise<AgentResult> {
    await clearActiveTurn();
    return withTurnDeadline(async signal => {
      if (!pending.settled) await this.client.confirmSession(pending.record.sessionId, signal);
      if (!pending.settled) {
        logEvent('info', 'dsh_owner_turn_retried', 'retry_turn');
        try {
          await this.submit(pending, text, signal);
        } catch (error) {
          if (!(error instanceof UncertainSubmission)) throw error;
          logFailure('warn', 'dsh_retry_uncertain', 'retry_turn', error);
        }
      }
      return pending.result;
    });
  }

  private async submit(pending: PendingTurn, text: string, signal?: AbortSignal): Promise<void> {
    const {sessionId, requestId} = pending.record;
    const command = await this.client.prompt(sessionId, text, requestId, signal);
    if (command !== undefined) pending.settle({text: command, reason: 'completed'});
  }

  private async discardActiveRecord(): Promise<void> {
    await clearActiveTurn().catch(error => logFailure('error', 'turn_record_cleanup_failed', 'clear_active_turn', error));
  }

  private finish(): void {
    this.active = undefined;
    this.controls.clear();
  }

  private async bind(conversationId: string): Promise<string> {
    const preset = presetFor(conversationId, this.config);
    if (!preset) throw new OperationError('bind_session', 'permission_denied');
    const previous = this.sessions.get(conversationId);
    if (previous) {
      try {
        this.client.follow(previous.id);
        await this.client.confirmSession(previous.id);
        return previous.id;
      } catch (error) {
        if (!hasCode(error, 'session/not-found')) throw error;
        this.client.forget(previous.id);
      }
    }
    const id = await this.client.createSession(this.config.cwd, preset);
    if (this.sessions.hasSession(id)) throw new Error('DSH 会话标识重复');
    await this.sessions.set(conversationId, {id, preset});
    this.client.follow(id);
    await this.client.confirmSession(id);
    return id;
  }

  private async listen(publish: () => void): Promise<void> {
    let lastFailure: FailureReason | undefined;
    for (;;) {
      let reason: FailureReason = 'connection_lost';
      let operation = 'read_event_stream';
      try {
        for await (const frame of this.client.events(() => {
          this.connected = true;
          if (lastFailure) logEvent('info', 'dsh_events_reconnected', 'read_event_stream');
          lastFailure = undefined;
          publish();
        }, this.active?.record.sessionId)) {
          await this.handle(frame);
        }
      } catch (error) {
        reason = failureReason(error);
        if (error instanceof OperationError) operation = error.operation;
      }
      if (reason !== lastFailure) logEvent('warn', 'dsh_events_disconnected', operation, reason);
      lastFailure = reason;
      this.connected = false;
      publish();
      this.controls.clear();
      await sleep(2000);
    }
  }

  private async handle(frame: DshEvent): Promise<void> {
    const pending = this.active;
    if (!pending || frame.sessionId !== pending.record.sessionId || pending.settled) return;
    if (frame.type === 'session/missing') {
      pending.settle({text: '', reason: 'error'});
      return;
    }
    if (frame.type === 'approval/requested' || frame.type === 'question/requested') {
      const owner = 'private:' + this.config.owner;
      if (!pending.tracker.started || pending.record.conversationId !== owner ||
          !this.config.ownerAllowed || this.sessions.get(owner)?.id !== frame.sessionId) return;
      await this.client.confirmSession(frame.sessionId);
      if (pending !== this.active || pending.settled) return;
      this.controls.offer(ownerRequest(frame, value => this.client.respond(frame.clientId, frame.eventId, value)));
      return;
    }
    const ended = pending.tracker.observe(frame);
    if (ended) {
      const reason = ended.reason === 'completed' ? 'completed' : ended.reason === 'error' ? 'error' : 'cancelled';
      pending.settle({reason, text: ended.text});
    }
  }
}
