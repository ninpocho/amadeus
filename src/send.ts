import type { Config } from './config.js';
import { isRecord } from './record.js';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { SENSITIVE_RE, SECRET_TOKEN_RE } from './sensitive.js';

export function groupReplies(send: (key: string, text: string) => Promise<void>, config: Config) {
  const tickets = new Map<string, {key: string; until: number}>();
  const secrets = [config.snow.accessToken, config.snow.wsToken, config.dsh.authToken].filter(Boolean);
  function issue(key: string): string {
    for (const [ticket, entry] of tickets) {
      if (entry.until < Date.now()) tickets.delete(ticket);
    }
    const ticket = 'ama_' + randomBytes(24).toString('hex');
    tickets.set(ticket, {key, until: Date.now() + 600_000});
    return ticket;
  }
  const server = createServer({requestTimeout: 15000}, async (req, res) => {
    function reply(status: number, message: string) {
      res.writeHead(status, {'content-type':'application/json'}).end(JSON.stringify({message}));
    }
    if (req.method !== 'POST' || req.url !== '/reply') return reply(404, '未知接口');
    if (req.headers.origin || req.headers.host !== '127.0.0.1:' + config.port ||
        req.headers['content-type'] !== 'application/json') return reply(403, '来源错误');
    const token = req.headers['x-amadeus-ticket'];
    if (typeof token !== 'string') return reply(403, '授权已失效');
    const entry = tickets.get(token);
    if (!entry || entry.until < Date.now() || !config.groupAllowed(entry.key.slice(6))) return reply(403, '授权已失效');
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 8192) return reply(413, '请求过大');
        chunks.push(chunk);
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const text = isRecord(body) ? body.text : undefined;
      if (Object.keys(body ?? {}).length !== 1 || typeof text !== 'string' || !text.trim() || text.length > 500) {
        return reply(400, '仅接受一条 1 到 500 字的文本');
      }
      if (SENSITIVE_RE.test(text) || text.match(SECRET_TOKEN_RE) || /ama_[a-f0-9]{48}/i.test(text) ||
          secrets.some(secret => secret && text.includes(secret))) return reply(403, '消息含敏感信息');
      if (!tickets.delete(token) || entry.until < Date.now()) return reply(403, '授权已失效');
      await send(entry.key, text);
      reply(200, '已发送');
    } catch (error) {
      reply(error instanceof SyntaxError ? 400 : 502, error instanceof SyntaxError ? '无效 JSON' : '未取得 QQ 发送回执');
    }
  });
  return {server, issue, revoke: (ticket: string) => tickets.delete(ticket)};
}
