import type { IncomingMessage, ServerResponse } from 'node:http';
import { isRecord } from '../src/record.js';

export interface SettingsHost {
  webServer: {getOrigin(): string; register(route: {
    kind: 'exact';
    path: string;
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  }): () => void};
  connection: {admit(request: IncomingMessage): {peer: {principal: {kind: string}}} | {rejection: number}};
}

export function registerSettings(
  ctx: SettingsHost,
  status: () => Promise<object>,
  update: (enabled: boolean) => Promise<void>,
  retry: () => Promise<void>,
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/amadeus/desktop-startup',
    async handler(request, response) {
      const reply = (code: number, body: object = {}) => {
        response.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(body));
      };
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) return reply(403);
      const admission = ctx.connection.admit(request);
      if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return reply(403);
      try {
        if (request.method === 'GET') return reply(200, await status());
        if (request.method !== 'POST') return reply(405);
        if ((request.headers.origin && request.headers.origin !== ctx.webServer.getOrigin()) ||
            request.headers['content-type'] !== 'application/json' ||
            request.headers['x-amadeus-settings'] !== '1') return reply(403);

        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of request) {
          const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          length += part.length;
          if (length > 1024) return reply(413);
          chunks.push(part);
        }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!isRecord(body) || Object.keys(body).length !== 1) return reply(400);
        if (typeof body.autoStartSnowLuma === 'boolean') {
          await update(body.autoStartSnowLuma);
        } else if (body.retry === true) {
          await retry();
        } else {
          return reply(400);
        }
        return reply(200, await status());
      } catch (error) {
        return reply(error instanceof SyntaxError ? 400 : 503);
      }
    },
  });
}
