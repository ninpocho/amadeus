import { loadConfig, presetFor, resolveAppPaths, type AppPaths, type Config } from '../src/config.js';
import { parseConversationKey } from '../src/core/conversation.js';
import { readSessions } from '../src/agent/session-registry.js';
import { OperationError } from '../src/failure.js';
import { logFailure } from '../src/log.js';
import { personaRevision, readSessionPersona } from '../src/persona/storage.js';
import type { DshHost } from './host-types.mjs';

export const name = 'amadeus-session';
export const inject = ['webServer', 'connection', 'sessions', 'sessionController', 'permissionPresets', 'systemPrompt'];

type Host = Pick<
  DshHost,
  'webServer' | 'connection' | 'sessions' | 'sessionController' | 'permissionPresets' | 'systemPrompt' | 'effect'
>;

export interface ConfigSnapshot {
  get(): Promise<Config>;
  reset(): void;
}

export interface SessionOptions {
  getConfig?: () => Promise<Config>;
  paths?: AppPaths;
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
  const getPaths = () => options.paths ?? resolveAppPaths();
  const ownSnapshot = createConfigSnapshot(() => loadConfig(getPaths()));
  const getConfig = options.getConfig ?? (() => ownSnapshot.get());

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'amadeus:qq-persona',
    order: 9500,
    interpolate: false,
    text({scope}) {
      const session = scope?.session;
      const preset = session?.header?.agentPreset;
      return session?.id && preset ? readSessionPersona(session.id, preset, getPaths().stateDir) : '';
    },
  }));
  async function confirmSessionById(id: string): Promise<{status: number; body?: object}> {
    let step = 'load_session_config';
    try {
      const paths = getPaths();
      const cfg = await getConfig();
      step = 'read_session_registry';
      const sessions = await readSessions(paths.stateDir);
      const matches = Object.entries(sessions).filter(([, entry]) => entry.id === id);
      if (matches.length !== 1) return {status: 409};
      const [key, entry] = matches[0];
      if (entry.preset !== presetFor(key, cfg)) return {status: 403};

      step = 'resolve_session_agent';
      let session = ctx.sessions.get(id);
      if (!session) {
        const restored = await ctx.sessionController.resolveAgent(id);
        if ('error' in restored) {
          if (restored.error.code === 'session/not-found') {
            return {status: 404, body: {code: 'session/not-found'}};
          }
          return {status: 503};
        }
        session = restored.agent.session;
      }
      if (session.header?.agentPreset !== entry.preset) return {status: 403};
      step = 'read_session_persona';
      if (personaRevision(readSessionPersona(id, entry.preset, paths.stateDir)) !== entry.personaRevision) {
        return {status: 503};
      }
      step = 'set_permission_preset';
      if (parseConversationKey(key)?.kind === 'private') await ctx.permissionPresets.set(session, cfg.sandbox);
      return {status: 200, body: {ready: true}};
    } catch (error) {
      const wrapped = error instanceof OperationError
        ? error
        : new OperationError(step, 'host_error', {
          cause: error,
          code: error instanceof Error ? error.name : undefined,
        });
      logFailure('error', 'dsh_session_check_failed', step, wrapped);
      return {status: 503};
    }
  }

  const disposers: Array<() => void> = [];

  if (typeof ctx.connection.fetch?.register === 'function') {
    const disposeFetch = ctx.connection.fetch.register({
      path: '/api/amadeus/session',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        if (request.method.toUpperCase() !== 'POST' || request.headers.get('origin')) {
          return new Response('', {status: 403});
        }
        const id = request.headers.get('x-amadeus-session');
        if (!id) return new Response('', {status: 400});
        const out = await confirmSessionById(id);
        return out.body
          ? new Response(JSON.stringify(out.body), {
            status: out.status,
            headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
          })
          : new Response('', {status: out.status});
      },
    });
    if (typeof disposeFetch === 'function') disposers.push(disposeFetch);
  }

  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/amadeus/session',
    async handler(req, res) {
      try {
        const admission = ctx.connection.admit(req);
        const denied = 'rejection' in admission || admission.peer.principal.kind !== 'owner' ||
          (typeof ctx.connection.requestRejection === 'function' && Boolean(ctx.connection.requestRejection(req)));
        if (denied || req.method !== 'POST' || req.headers.origin ||
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
          res.writeHead(403).end();
          return;
        }
        const id = req.headers['x-amadeus-session'];
        if (typeof id !== 'string' || !id) { res.writeHead(400).end(); return; }
        const out = await confirmSessionById(id);
        if (out.body) {
          res.writeHead(out.status, {'content-type': 'application/json'}).end(JSON.stringify(out.body));
        } else {
          res.writeHead(out.status).end();
        }
      } catch (error) {
        const wrapped = error instanceof OperationError
          ? error
          : new OperationError('admit_session_request', 'host_error', {
            cause: error,
            code: error instanceof Error ? error.name : undefined,
          });
        logFailure('error', 'dsh_session_check_failed', 'admit_session_request', wrapped);
        res.writeHead(503).end();
      }
    },
  }));
  ctx.effect(() => () => {
    for (const dispose of disposers) dispose();
    ownSnapshot.reset();
  });
}
