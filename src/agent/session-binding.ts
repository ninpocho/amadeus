import { presetFor, resolveAppPaths, type Config } from '../config.js';
import { parseConversationKey } from '../core/conversation.js';
import { OperationError } from '../failure.js';
import { logFailure } from '../log.js';
import { summarizeHandoff } from '../persona/handoff.js';
import { composePersona, type PersonaProfile } from '../persona/profile.js';
import { personaRevision, saveSessionPersona } from '../persona/storage.js';
import { hasCode } from '../record.js';
import type { DshClient } from './client.js';
import type { DshEventStream } from './event-stream.js';
import type { SessionRegistry } from './session-registry.js';

export class SessionBinding {
  constructor(private readonly client: Pick<DshClient, 'confirmSession' | 'createSession' | 'readSessionEvents'>,
    private readonly events: Pick<DshEventStream, 'follow' | 'forget'>, private readonly config: Config,
    private readonly sessions: SessionRegistry, private readonly secrets: readonly string[],
    private readonly readPersona: () => Promise<PersonaProfile>,
    private readonly stateDir = resolveAppPaths().stateDir,
    private readonly sensitivePaths: readonly string[] = []) {}

  ownsPrivateSession(conversationId: string, sessionId: string): boolean {
    const ref = parseConversationKey(conversationId);
    return this.config.ownerAllowed && ref?.kind === 'private' && ref.peerId === this.config.owner &&
      this.sessions.get(conversationId)?.id === sessionId;
  }

  async bind(conversationId: string, signal: AbortSignal): Promise<{sessionId: string; handoff?: string}> {
    const preset = presetFor(conversationId, this.config);
    if (!preset) throw new OperationError('bind_session', 'permission_denied');
    const profile = await this.readPersona();
    const persona = composePersona(profile, conversationId);
    const revision = personaRevision(persona);
    const previous = this.sessions.get(conversationId);
    const changingPersona = previous !== undefined && previous.personaRevision !== revision;
    if (previous && !changingPersona) {
      this.events.follow(previous.id);
      try {
        await this.client.confirmSession(previous.id, signal);
        return {sessionId: previous.id};
      } catch (error) {
        signal.throwIfAborted();
        if (!hasCode(error, 'session/not-found')) throw error;
      }
    }
    let handoff: string | undefined;
    if (changingPersona) {
      const historySignal = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
      try {
        const history = await this.client.readSessionEvents(previous.id, historySignal, 20);
        handoff = summarizeHandoff(history, parseConversationKey(conversationId)?.kind === 'group', this.secrets, this.sensitivePaths);
      } catch (error) {
        signal.throwIfAborted();
        logFailure('warn', 'persona_handoff_history_unavailable', 'read_session_history', error);
      }
    }
    const sessionId = await this.client.createSession(this.config.cwd, preset, signal);
    await saveSessionPersona(sessionId, preset, persona, signal, this.stateDir);
    await this.sessions.set(conversationId, {id: sessionId, preset, personaRevision: revision}, signal);
    signal.throwIfAborted();
    if (previous) this.events.forget(previous.id);
    this.events.follow(sessionId);
    await this.client.confirmSession(sessionId, signal);
    return {sessionId, handoff};
  }
}
