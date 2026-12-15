import type { IncomingMessage, ServerResponse } from 'node:http';
import { ZodError } from 'zod';
import { isRecord, validId } from '../src/record.js';
import { OperationError } from '../src/failure.js';
import { logFailure } from '../src/log.js';
import { generatePersonaTemplates } from '../src/persona/settings.js';
import type { DshHost } from './host-types.mjs';

export type SettingsHost = Pick<DshHost, 'webServer' | 'connection'>;

export interface StrategyRoutesDeps {
  readConfig(): Promise<object>;
  saveConfig(settings: unknown): Promise<object>;
  restartBridge?(force?: boolean): Promise<{restarted: boolean; ownerBusy?: boolean}>;
  getDiagnostics(): Promise<object>;
  inspectMemory(groupId: string): Promise<object>;
  mutateMemory(mutation: unknown): Promise<object>;
}

function isSettingsOwner(ctx: SettingsHost, request: IncomingMessage): boolean {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) return false;
  const admission = ctx.connection.admit(request);
  return !('rejection' in admission) && admission.peer.principal.kind === 'owner';
}

function isSettingsWrite(ctx: SettingsHost, request: IncomingMessage): boolean {
  const mediaType = (request.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
  return (!request.headers.origin || request.headers.origin === ctx.webServer.getOrigin()) &&
    mediaType === 'application/json' && request.headers['x-amadeus-settings'] === '1';
}

function settingsReply(response: ServerResponse, code: number, body: object = {}): void {
  response.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(body));
}

async function readSettingsBody(request: IncomingMessage, limit: number): Promise<{body: unknown} | {status: 400 | 413}> {
  const chunks: Buffer[] = [];
  let length = 0;
  let exceeded = false;
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += part.length;
    if (length > limit) {
      exceeded = true;
      continue;
    }
    chunks.push(part);
  }
  if (exceeded) return {status: 413};
  try {
    return {body: JSON.parse(Buffer.concat(chunks).toString('utf8'))};
  } catch (error) {
    if (error instanceof SyntaxError) return {status: 400};
    throw error;
  }
}

export function registerSettings(
  ctx: SettingsHost,
  status: () => Promise<object>,
  update: (enabled: boolean) => Promise<void>,
  retry: () => Promise<void>,
  savePassword: (password: string) => Promise<string | undefined>,
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/amadeus/desktop-startup',
    async handler(request, response) {
      const reply = (code: number, body?: object) => settingsReply(response, code, body);
      if (!isSettingsOwner(ctx, request)) return reply(403);
      try {
        if (request.method === 'GET') return reply(200, await status());
        if (request.method !== 'POST') return reply(405);
        if (!isSettingsWrite(ctx, request)) return reply(403);
        const payload = await readSettingsBody(request, 2048);
        if ('status' in payload) return reply(payload.status);
        const {body} = payload;
        if (!isRecord(body) || Object.keys(body).length !== 1) return reply(400);
        if (body.generatePersonaTemplates === true) {
          return reply(200, {created: await generatePersonaTemplates()});
        }
        if (typeof body.autoStartSnowLuma === 'boolean') {
          await update(body.autoStartSnowLuma);
        } else if (body.retry === true) {
          await retry();
        } else if (typeof body.snowLumaPassword === 'string' &&
            body.snowLumaPassword.length > 0 && body.snowLumaPassword.length <= 256) {
          const credentialError = await savePassword(body.snowLumaPassword);
          return reply(200, {...await status(), credentialError});
        } else {
          return reply(400);
        }
        return reply(200, await status());
      } catch (error) {
        logFailure('error', 'desktop_settings_failed', 'handle_desktop_settings', error);
        return reply(503);
      }
    },
  });
}

function isValidationError(error: unknown): boolean {
  return error instanceof ZodError || (error instanceof OperationError && error.reason === 'invalid_config');
}

export function registerStrategyRoutes(
  ctx: SettingsHost,
  deps: StrategyRoutesDeps,
): () => void {
  const unregisters: Array<() => void> = [];

  unregisters.push(ctx.webServer.register({
    kind: 'exact',
    path: '/amadeus/chatting-config',
    async handler(request, response) {
      const reply = (code: number, body?: object) => settingsReply(response, code, body);
      if (!isSettingsOwner(ctx, request)) return reply(403);
      try {
        if (request.method === 'GET') return reply(200, await deps.readConfig());
        if (request.method !== 'POST') return reply(405);
        if (!isSettingsWrite(ctx, request)) return reply(403);
        const payload = await readSettingsBody(request, 65_536);
        if ('status' in payload) return reply(payload.status);
        const {body} = payload;
        if (!isRecord(body)) return reply(400);

        if (body.restartOnly === true) {
          const outcome = deps.restartBridge
            ? await deps.restartBridge(body.forceRestart === true)
            : {restarted: false};
          return reply(200, outcome);
        }

        if (!Object.hasOwn(body, 'settings')) return reply(400);
        const saved = await deps.saveConfig(body.settings);
        let restartOutcome: {restarted: boolean; ownerBusy?: boolean} = {restarted: false};
        if (body.restartBridge === true && deps.restartBridge) {
          restartOutcome = await deps.restartBridge(body.forceRestart === true);
        }
        return reply(200, {settings: saved, ...restartOutcome});
      } catch (error) {
        if (isValidationError(error)) return reply(400, {error: 'invalid_config'});
        logFailure('error', 'chatting_settings_failed', 'handle_chatting_settings', error);
        return reply(503);
      }
    },
  }));

  unregisters.push(ctx.webServer.register({
    kind: 'exact',
    path: '/amadeus/diagnostics',
    async handler(request, response) {
      const reply = (code: number, body?: object) => settingsReply(response, code, body);
      if (!isSettingsOwner(ctx, request)) return reply(403);
      if (request.method !== 'GET') return reply(405);
      try {
        return reply(200, await deps.getDiagnostics());
      } catch (error) {
        logFailure('error', 'diagnostics_read_failed', 'handle_diagnostics', error);
        return reply(503);
      }
    },
  }));

  unregisters.push(ctx.webServer.register({
    kind: 'exact',
    path: '/amadeus/memory',
    async handler(request, response) {
      const reply = (code: number, body?: object) => settingsReply(response, code, body);
      if (!isSettingsOwner(ctx, request)) return reply(403);
      try {
        if (request.method === 'GET') {
          const url = URL.parse(request.url ?? '', 'http://127.0.0.1');
          const groupId = url?.searchParams.get('groupId') ?? '';
          if (!validId(groupId)) return reply(400, {error: 'invalid_group'});
          return reply(200, await deps.inspectMemory(groupId));
        }
        if (request.method !== 'POST') return reply(405);
        if (!isSettingsWrite(ctx, request)) return reply(403);
        const payload = await readSettingsBody(request, 32_768);
        if ('status' in payload) return reply(payload.status);
        const {body} = payload;
        if (!isRecord(body)) return reply(400);
        if (body.action === 'inspect') {
          const groupId = typeof body.groupId === 'string' ? body.groupId : '';
          if (!validId(groupId)) return reply(400, {error: 'invalid_group'});
          return reply(200, await deps.inspectMemory(groupId));
        }
        return reply(200, await deps.mutateMemory(body));
      } catch (error) {
        if (isValidationError(error)) return reply(400, {error: 'invalid_mutation'});
        logFailure('error', 'memory_admin_failed', 'handle_memory_admin', error);
        return reply(503);
      }
    },
  }));

  return () => {
    for (const unregister of unregisters) unregister();
  };
}
