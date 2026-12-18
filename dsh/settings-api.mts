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

interface SettingsReply {
  status: number;
  body?: object;
}

interface NormalizedRequest {
  method: string;
  url: string;
  getHeader(name: string): string | undefined;
  readJson(limit: number): Promise<{body: unknown} | {status: 400 | 413}>;
}

function isSettingsOwner(ctx: SettingsHost, request: IncomingMessage): boolean {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) return false;
  const admission = ctx.connection.admit(request);
  return !('rejection' in admission) && admission.peer.principal.kind === 'owner';
}

function isAllowedOrigin(ctx: SettingsHost, origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin === 'dsh-app://app') return true;
  try {
    return origin === ctx.webServer.getOrigin();
  } catch {
    return false;
  }
}

function isSettingsWrite(ctx: SettingsHost, request: NormalizedRequest): boolean {
  const mediaType = (request.getHeader('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
  return isAllowedOrigin(ctx, request.getHeader('origin')) &&
    mediaType === 'application/json' && request.getHeader('x-amadeus-settings') === '1';
}

function settingsReply(response: ServerResponse, code: number, body: object = {}): void {
  response.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(body));
}

function fetchReply(code: number, body: object = {}): Response {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
  });
}

async function readNodeBody(request: IncomingMessage, limit: number): Promise<{body: unknown} | {status: 400 | 413}> {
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

async function readFetchBody(request: Request, limit: number): Promise<{body: unknown} | {status: 400 | 413}> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > limit) return {status: 413};
  try {
    return {body: JSON.parse(new TextDecoder('utf-8').decode(bytes))};
  } catch (error) {
    if (error instanceof SyntaxError) return {status: 400};
    throw error;
  }
}

function mountSettingsRoute(
  ctx: SettingsHost,
  apiPath: string,
  legacyPath: string,
  methods: string[],
  handle: (request: NormalizedRequest) => Promise<SettingsReply>,
): () => void {
  const unregisters: Array<() => void> = [];

  // DSH 0.3.0+ authenticated connection carrier (used by Electron dsh-app:// renderer)
  if (typeof ctx.connection.fetch?.register === 'function') {
    const disposeFetch = ctx.connection.fetch.register({
      path: apiPath,
      methods,
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        const normalized: NormalizedRequest = {
          method: request.method.toUpperCase(),
          url: request.url,
          getHeader: name => request.headers.get(name) ?? undefined,
          readJson: limit => readFetchBody(request, limit),
        };
        const out = await handle(normalized);
        return fetchReply(out.status, out.body);
      },
    });
    if (typeof disposeFetch === 'function') unregisters.push(disposeFetch);
    return () => {
      for (const unregister of unregisters) unregister();
    };
  }

  // DSH 0.2.x & direct loopback HTTP carrier
  const registerNodePath = (path: string) => {
    unregisters.push(ctx.webServer.register({
      kind: 'exact',
      path,
      async handler(request, response) {
        if (!isSettingsOwner(ctx, request)) return settingsReply(response, 403);
        const normalized: NormalizedRequest = {
          method: (request.method ?? 'GET').toUpperCase(),
          url: request.url ?? path,
          getHeader: name => {
            const val = request.headers[name.toLowerCase()];
            return Array.isArray(val) ? val[0] : val;
          },
          readJson: limit => readNodeBody(request, limit),
        };
        const out = await handle(normalized);
        settingsReply(response, out.status, out.body);
      },
    }));
  };
  registerNodePath(apiPath);
  if (legacyPath !== apiPath) registerNodePath(legacyPath);

  return () => {
    for (const unregister of unregisters) unregister();
  };
}

export function registerSettings(
  ctx: SettingsHost,
  status: () => Promise<object>,
  update: (enabled: boolean) => Promise<void>,
  retry: () => Promise<void>,
  savePassword: (password: string) => Promise<string | undefined>,
): () => void {
  return mountSettingsRoute(ctx, '/api/amadeus/desktop-startup', '/amadeus/desktop-startup', ['GET', 'POST'], async request => {
    try {
      if (request.method === 'GET') return {status: 200, body: await status()};
      if (request.method !== 'POST') return {status: 405};
      if (!isSettingsWrite(ctx, request)) return {status: 403};
      const payload = await request.readJson(2048);
      if ('status' in payload) return {status: payload.status};
      const {body} = payload;
      if (!isRecord(body) || Object.keys(body).length !== 1) return {status: 400};
      if (body.generatePersonaTemplates === true) {
        return {status: 200, body: {created: await generatePersonaTemplates()}};
      }
      if (typeof body.autoStartSnowLuma === 'boolean') {
        await update(body.autoStartSnowLuma);
      } else if (body.retry === true) {
        await retry();
      } else if (typeof body.snowLumaPassword === 'string' &&
          body.snowLumaPassword.length > 0 && body.snowLumaPassword.length <= 256) {
        const credentialError = await savePassword(body.snowLumaPassword);
        return {status: 200, body: {...await status(), credentialError}};
      } else {
        return {status: 400};
      }
      return {status: 200, body: await status()};
    } catch (error) {
      logFailure('error', 'desktop_settings_failed', 'handle_desktop_settings', error);
      return {status: 503};
    }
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

  unregisters.push(mountSettingsRoute(ctx, '/api/amadeus/chatting-config', '/amadeus/chatting-config', ['GET', 'POST'], async request => {
    try {
      if (request.method === 'GET') return {status: 200, body: await deps.readConfig()};
      if (request.method !== 'POST') return {status: 405};
      if (!isSettingsWrite(ctx, request)) return {status: 403};
      const payload = await request.readJson(65_536);
      if ('status' in payload) return {status: payload.status};
      const {body} = payload;
      if (!isRecord(body)) return {status: 400};

      if (body.restartOnly === true) {
        const outcome = deps.restartBridge
          ? await deps.restartBridge(body.forceRestart === true)
          : {restarted: false};
        return {status: 200, body: outcome};
      }

      if (!Object.hasOwn(body, 'settings')) return {status: 400};
      const saved = await deps.saveConfig(body.settings);
      let restartOutcome: {restarted: boolean; ownerBusy?: boolean} = {restarted: false};
      if (body.restartBridge === true && deps.restartBridge) {
        restartOutcome = await deps.restartBridge(body.forceRestart === true);
      }
      return {status: 200, body: {settings: saved, ...restartOutcome}};
    } catch (error) {
      if (isValidationError(error)) return {status: 400, body: {error: 'invalid_config'}};
      logFailure('error', 'chatting_settings_failed', 'handle_chatting_settings', error);
      return {status: 503};
    }
  }));

  unregisters.push(mountSettingsRoute(ctx, '/api/amadeus/diagnostics', '/amadeus/diagnostics', ['GET'], async request => {
    if (request.method !== 'GET') return {status: 405};
    try {
      return {status: 200, body: await deps.getDiagnostics()};
    } catch (error) {
      logFailure('error', 'diagnostics_read_failed', 'handle_diagnostics', error);
      return {status: 503};
    }
  }));

  unregisters.push(mountSettingsRoute(ctx, '/api/amadeus/memory', '/amadeus/memory', ['GET', 'POST'], async request => {
    try {
      if (request.method === 'GET') {
        const url = URL.parse(request.url, 'http://127.0.0.1');
        const groupId = url?.searchParams.get('groupId') ?? '';
        if (!validId(groupId)) return {status: 400, body: {error: 'invalid_group'}};
        return {status: 200, body: await deps.inspectMemory(groupId)};
      }
      if (request.method !== 'POST') return {status: 405};
      if (!isSettingsWrite(ctx, request)) return {status: 403};
      const payload = await request.readJson(32_768);
      if ('status' in payload) return {status: payload.status};
      const {body} = payload;
      if (!isRecord(body)) return {status: 400};
      if (body.action === 'inspect') {
        const groupId = typeof body.groupId === 'string' ? body.groupId : '';
        if (!validId(groupId)) return {status: 400, body: {error: 'invalid_group'}};
        return {status: 200, body: await deps.inspectMemory(groupId)};
      }
      return {status: 200, body: await deps.mutateMemory(body)};
    } catch (error) {
      if (isValidationError(error)) return {status: 400, body: {error: 'invalid_mutation'}};
      logFailure('error', 'memory_admin_failed', 'handle_memory_admin', error);
      return {status: 503};
    }
  }));

  return () => {
    for (const unregister of unregisters) unregister();
  };
}
