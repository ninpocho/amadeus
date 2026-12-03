import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { presetFor, type Config } from '../config.js';
import type { AgentInteraction, AgentPort, AgentResult, ChatMessage } from '../core/contracts.js';
import { hasCode } from '../record.js';
import { DshClient, UncertainSubmission, type DshEvent } from './client.js';
import { createTurnCollector } from './events.js';
import { ownerRequest } from './interaction.js';
import { clearActiveTurn, readActiveTurn, saveActiveTurn, type ActiveTurn } from './active-turn.js';
import type { SessionRegistry } from './session-registry.js';
import { TurnRecovery, type RecoveryState } from './turn-recovery.js';
import { failureReason, OperationError, type FailureReason } from '../failure.js';
import { logEvent, logFailure } from '../log.js';

export interface DshStatus {
  connected: boolean;
  recovery: RecoveryState;
}

function watch(record: ActiveTurn) {
  return {record, result: Promise.withResolvers<AgentResult>(), collector: createTurnCollector()};
}

interface ControlEvents {
  offer(request: AgentInteraction): void;
  clear(): void;
}

export class DshAgent implements AgentPort {
  private active?: ReturnType<typeof watch>;
  private connected = false;
  private recovery?: TurnRecovery;
  private readonly recent = new Map<string, Set<string | number>>();

  constructor(private readonly client: DshClient, private readonly config: Config,
    private readonly sessions: SessionRegistry, private readonly controls: ControlEvents) {}

  async start(report: (status: DshStatus) => void): Promise<void> {
    const publish = () => report({connected: this.connected, recovery: this.recovery?.state ?? 'idle'});
    const record = await readActiveTurn();
    if (record) {
      this.recovery = new TurnRecovery(record, clearActiveTurn, state => {
        if (state === 'idle') {
          this.recovery = undefined;
          this.controls.clear();
        }
        publish();
      });
      this.client.follow(record.sessionId);
    }
    publish();
    void this.listen(publish);
  }

  async run(message: ChatMessage, replyTicket?: string): Promise<AgentResult> {
    if (this.active || this.recovery) throw new OperationError('start_turn', 'invalid_state');
    const sessionId = await this.bind(message.conversationId);
    const requestId = randomUUID();
    const pending = watch({sessionId, conversationId: message.conversationId, requestId});
    await saveActiveTurn(pending.record);
    this.active = pending;
    const prompt = replyTicket ? '请用 qq_send_message 回复，凭据为 ' + replyTicket + '\n群消息：' + message.text : message.text;
    try {
      const command = await this.client.prompt(sessionId, prompt, requestId);
      if (command !== undefined) pending.result.resolve({text: command, reason: 'completed'});
    } catch (error) {
      if (!(error instanceof UncertainSubmission)) {
        await this.finish();
        throw error;
      }
      logFailure('warn', 'dsh_submission_uncertain', 'submit_prompt', error);
    }
    const result = await pending.result.promise;
    await this.finish();
    return result;
  }

  private async finish(): Promise<void> {
    await clearActiveTurn();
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
          void this.recovery?.verifySession(id => this.client.checkSessionExists(id));
        }, this.recovery?.record.sessionId)) {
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
    const recovery = this.recovery;
    if (frame.type === 'session/missing') {
      recovery?.sessionMissing(frame.sessionId);
      return;
    }
    if (frame.type === 'approval/requested' || frame.type === 'question/requested') {
      const owner = 'private:' + this.config.owner;
      const record = pending?.record ?? (recovery?.acceptsInput ? recovery.record : undefined);
      if (!record || frame.sessionId !== record.sessionId || record.conversationId !== owner ||
          !this.config.ownerAllowed || this.sessions.get(owner)?.id !== frame.sessionId) return;
      await this.client.confirmSession(frame.sessionId);
      if (pending !== this.active || recovery !== this.recovery || (recovery && !recovery.acceptsInput)) return;
      this.controls.offer(ownerRequest(frame, value => this.client.respond(frame.clientId, frame.eventId, value)));
      return;
    }
    recovery?.observe(frame);
    let recent = this.recent.get(frame.sessionId);
    if (!recent) { recent = new Set(); this.recent.set(frame.sessionId, recent); }
    const snapshot = frame.type === 'session/snapshot';
    const events = snapshot ? frame.records : [frame.event];
    const matching = pending?.record.sessionId === frame.sessionId ? pending : undefined;
    if (matching && snapshot && events.some(event => event.data.turn === matching.record.turn &&
        (event.type === 'turn/start' || event.type === 'assistant/message'))) matching.collector = createTurnCollector();
    for (const event of events) {
      const {turn, requestId} = event.data;
      if (typeof turn !== 'number' && typeof turn !== 'string') continue;
      if (matching && matching.record.turn === undefined && !recent.has(turn)) {
        const matchesRequest = requestId === matching.record.requestId;
        const liveStart = !snapshot && requestId === undefined && (event.type === 'turn/start' || event.type === 'assistant/message');
        if (matchesRequest || liveStart) {
          matching.record.turn = turn;
          await saveActiveTurn(matching.record);
        }
      }
      if (matching && turn === matching.record.turn) {
        const ended = matching.collector.push(event);
        if (ended) {
          const reason = ended.reason === 'completed' ? 'completed' : ended.reason === 'error' ? 'error' : 'cancelled';
          matching.result.resolve({reason, text: ended.text});
        }
      }
      if (event.type === 'turn/end') {
        recent.add(turn);
        if (recent.size > 200) recent.delete(recent.values().next().value!);
      }
    }
  }
}
