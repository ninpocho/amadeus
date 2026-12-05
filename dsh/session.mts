import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadConfig, presetFor, resolveAppPaths, type Config } from '../src/config.js';
import { parseConversationKey } from '../src/core/conversation.js';
import { readSessions } from '../src/agent/session-registry.js';
import { logFailure } from '../src/log.js';
import { personaRevision, readSessionPersona } from '../src/persona/storage.js';

export const name = 'amadeus-session';
export const inject = ['webServer', 'connection', 'sessions', 'sessionController', 'permissionPresets', 'systemPrompt'];

interface Session { id?: string; header?: {agentPreset?: string} }
interface Host {
  webServer: {register(route: {kind: 'exact'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void>}): () => void};
  connection: {requestRejection(req: IncomingMessage): unknown};
  sessions: {get(id: string): Session | undefined};
  sessionController: {resolveAgent(id: string): Promise<{agent: {session: Session}} | {error: {code: string}}>};
  permissionPresets: {set(session: Session, sandbox: string): unknown};
  systemPrompt: {section(section: {name: string; order: number; interpolate: boolean;
    text: (context: {scope?: {session?: Session}}) => string}): () => void};
  effect(register: () => () => void): void;
}

export interface ConfigSnapshot {
  get(): Promise<Config>;
  reset(): void;
}

export interface SessionOptions {
  getConfig?: () => Promise<Config>;
}

/**
 * Caches `config.json` per bridge lifecycle so host session validation matches the running bridge process.
 * Retries automatically after transient load failures until a valid snapshot is established.
 */
export function createConfigSnapshot(load = () => loadConfig(resolveAppPaths())): ConfigSnapshot {
  let snapshot: Promise<Config> | undefined;
  return {
    get(): Promise<Config> {
      if (!snapshot) {
        const pending = load();
        snapshot = pending;
        void pending.catch(() => {
          if (snapshot === pending) snapshot = undefined;
        });
      }
      return snapshot;
    },
    reset(): void {
      snapshot = undefined;
    },
  };
}

export function apply(ctx: Host, options: SessionOptions = {}): void {
  const ownSnapshot = createConfigSnapshot();
  const getConfig = options.getConfig ?? (() => ownSnapshot.get());

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'amadeus:qq-persona',
    order: 9500,
    interpolate: false,
    text({scope}) {
      const session = scope?.session;
      const preset = session?.header?.agentPreset;
      return session?.id && preset ? readSessionPersona(session.id, preset, resolveAppPaths().stateDir) : '';
    },
  }));
  const dispose = ctx.webServer.register({
    kind: 'exact', path: '/amadeus/session',
    async handler(req, res) {
      try {
        const denied = ctx.connection.requestRejection(req);
        if (denied || req.method !== 'POST' || req.headers.origin ||
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
          res.writeHead(403).end();
          return;
        }
        const id = req.headers['x-amadeus-session'];
        if (typeof id !== 'string' || !id) { res.writeHead(400).end(); return; }
        const paths = resolveAppPaths();
        const cfg = await getConfig();
        const sessions = await readSessions(paths.stateDir);
        const matches = Object.entries(sessions).filter(([, entry]) => entry.id === id);
        if (matches.length !== 1) { res.writeHead(409).end(); return; }
        const [key, entry] = matches[0];
        if (entry.preset !== presetFor(key, cfg)) { res.writeHead(403).end(); return; }

        let session = ctx.sessions.get(id);
        if (!session) {
          const restored = await ctx.sessionController.resolveAgent(id);
          if ('error' in restored) {
            if (restored.error.code === 'session/not-found') {
              res.writeHead(404, {'content-type':'application/json'}).end(JSON.stringify({code:'session/not-found'}));
            } else {
              res.writeHead(503).end();
            }
            return;
          }
          session = restored.agent.session;
        }
        if (session.header?.agentPreset !== entry.preset) {
          res.writeHead(403).end(); return;
        }
        if (personaRevision(readSessionPersona(id, entry.preset, paths.stateDir)) !== entry.personaRevision) {
          res.writeHead(503).end();
          return;
        }
        if (parseConversationKey(key)?.kind === 'private') await ctx.permissionPresets.set(session, cfg.sandbox);
        res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({ready:true}));
      } catch (error) {
        logFailure('error', 'dsh_session_check_failed', 'confirm_session', error);
        res.writeHead(503).end();
      }
    },
  });
  ctx.effect(() => () => {
    dispose();
    ownSnapshot.reset();
  });
}
