import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { presetFor, type Config } from '../config.js';
import type { AgentInteraction, AgentPort, AgentResult, ChatMessage } from '../core/contracts.js';
import { hasCode } from '../record.js';
import { DshClient, UncertainSubmission } from './client.js';
import { createTurnCollector, type Frame } from './events.js';
import { ownerRequest } from './interaction.js';
import { clearActiveTurn, readActiveTurn, saveActiveTurn, type ActiveTurn } from './active-turn.js';
import type { SessionRegistry } from './session-registry.js';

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
  private recovering = false;
  private readonly recent = new Map<string, Set<string | number>>();

  constructor(private readonly client: DshClient, private readonly config: Config,
    private readonly sessions: SessionRegistry, private readonly controls: ControlEvents) {}

  async start(setAvailable: (ready: boolean) => void): Promise<void> {
    const record = await readActiveTurn();
    if (record) {
      this.recovering = true;
      this.active = watch(record);
      this.client.follow(record.sessionId);
      void this.active.result.promise.then(async () => {
        await this.finish();
        this.recovering = false;
        setAvailable(this.connected);
      }).catch(() => console.error('无法清理已恢复的回合记录，调度暂停'));
    }
    void this.listen(setAvailable);
  }

  async run(message: ChatMessage, replyTicket?: string): Promise<AgentResult> {
    if (this.active) throw new Error('上一回合尚未完成');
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
      console.error('DSH 投递状态未知，正在等待当前回合的结束事件');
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
    if (!preset) throw new Error('来源无权限');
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

  private async listen(setAvailable: (ready: boolean) => void): Promise<void> {
    for (;;) {
      try {
        for await (const frame of this.client.events(() => {
          this.connected = true;
          setAvailable(!this.recovering);
        })) {
          await this.handle(frame);
        }
      } catch { console.error('DSH 事件连接中断，正在重连'); }
      this.connected = false;
      setAvailable(false);
      this.controls.clear();
      await sleep(2000);
    }
  }

  private async handle(frame: Frame): Promise<void> {
    const pending = this.active;
    if (frame.type === 'approval/requested' || frame.type === 'question/requested') {
      const owner = 'private:' + this.config.owner;
      if (!pending || frame.sessionId !== pending.record.sessionId || pending.record.conversationId !== owner ||
          !this.config.ownerAllowed || this.sessions.get(owner)?.id !== frame.sessionId) return;
      await this.client.confirmSession(frame.sessionId);
      if (pending !== this.active) return;
      this.controls.offer(ownerRequest(frame, value => this.client.respond(frame.clientId, frame.eventId, value)));
      return;
    }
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
