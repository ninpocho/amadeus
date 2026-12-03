import { presetFor, type Config } from '../config.js';
import { OperationError } from '../failure.js';
import { hasCode } from '../record.js';
import type { DshClient } from './client.js';
import type { DshEventStream } from './event-stream.js';
import type { SessionRegistry } from './session-registry.js';

export class SessionBinding {
  constructor(private readonly client: Pick<DshClient, 'confirmSession' | 'createSession'>,
    private readonly events: Pick<DshEventStream, 'follow' | 'forget'>, private readonly config: Config,
    private readonly sessions: SessionRegistry) {}

  ownsPrivateSession(conversationId: string, sessionId: string): boolean {
    return this.config.ownerAllowed && conversationId === 'private:' + this.config.owner &&
      this.sessions.get(conversationId)?.id === sessionId;
  }

  async bind(conversationId: string, signal: AbortSignal): Promise<string> {
    const preset = presetFor(conversationId, this.config);
    if (!preset) throw new OperationError('bind_session', 'permission_denied');
    const previous = this.sessions.get(conversationId);
    if (previous) {
      this.events.follow(previous.id);
      try {
        await this.client.confirmSession(previous.id, signal);
        return previous.id;
      } catch (error) {
        signal.throwIfAborted();
        if (!hasCode(error, 'session/not-found')) throw error;
        this.events.forget(previous.id);
      }
    }
    const id = await this.client.createSession(this.config.cwd, preset, signal);
    await this.sessions.set(conversationId, {id, preset}, signal);
    signal.throwIfAborted();
    this.events.follow(id);
    await this.client.confirmSession(id, signal);
    return id;
  }
}
