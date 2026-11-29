import { createServer, type RequestListener, type Server } from 'node:http';

type ConsoleListenerOptions = {
  port: number;
  log(message: string): void;
  reportError(message: string): void;
  onListening(): void;
  exit(code: 1 | 2): void;
};

/** Bind the local console and report socket errors through the bridge's exit policy. */
export function startConsoleListener(
  { port, log, reportError, onListening, exit }: ConsoleListenerOptions,
  handleRequest: RequestListener,
): Server {
  const server = createServer(handleRequest);
  server.on('error', (error: NodeJS.ErrnoException) => {
    log(`控制台服务错误: ${error.message}`);
    // The supervisor treats exit 2 as an existing instance and stops retrying.
    if (error.code === 'EADDRINUSE') {
      reportError(`[bridge] 控制台端口 ${port} 已被占用（可能已有实例在运行），退出。`);
      exit(2);
      return;
    }
    exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    log(`本地控制台已启动：http://127.0.0.1:${port}`);
    onListening();
  });
  return server;
}

// Structural subset of node:http used by the bridge.
type Request = {
  method?: string; url?: string; headers: Record<string, string | undefined>;
  pause(): void;
  on(event: 'data', listener: (chunk: Uint8Array) => void): void;
  on(event: 'end' | 'error' | 'aborted', listener: () => void): void;
};
type Response = {
  writeHead(status: number, headers: Record<string, string>): void;
  end(body?: string): void;
};
export type CallerKind = 'console' | 'session' | 'legacy';
export type Caller = { kind: CallerKind; token?: string };

type RouteRequest = { caller: Caller; url: URL; readBody(): Promise<Record<string, unknown>> };
type Reply = { status: number; body: unknown };
export type Route = {
  callers: readonly CallerKind[];
  handle(request: RouteRequest): Reply | Promise<Reply>;
};

export const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

function readJsonBody(req: Request) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const MAX_BODY_BYTES = 1_000_000;
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    const fail = (status: number, message: string) => {
      if (settled) return;
      settled = true;
      if (bodyTimer) clearTimeout(bodyTimer);
      reject(Object.assign(new Error(message), { statusCode: status }));
    };
    const done = (val: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      if (bodyTimer) clearTimeout(bodyTimer);
      resolve(val);
    };
    // 提前按 Content-Length 拒绝超限请求体
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      fail(413, '请求体过大（超过 1MB）');
      return;
    }
    bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
    req.on('data', (buf) => {
      if (settled) return;
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        req.pause();
        fail(413, '请求体过大（超过 1MB）');
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const data = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      if (!data.trim()) { done({}); return; }
      let parsed;
      try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(400, '请求体必须是 JSON 对象');
        return;
      }
      done(parsed);
    });
    // 请求体超限/连接异常时也要结束等待，避免 handler 悬挂
    req.on('error', () => fail(400, '请求体读取失败'));
    req.on('aborted', () => fail(400, '请求体读取中断'));
  });
}

export function openHttpRequest(
  req: Request, res: Response, port: number,
  auth: { consoleTokenMatches(token: string): boolean; isLiveAgentToken(token: string): boolean },
  routes: ReadonlyMap<string, Route>
) {
  let url;
  try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); }
  catch {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
    res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
    return;
  }
  const sendJson = (obj: unknown, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
    res.end(JSON.stringify(obj, null, 2));
  };
  if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
    res.writeHead(204, SECURITY_HEADERS);
    res.end();
    return;
  }
  const hostHeader = String(req.headers.host ?? '');
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!allowedHosts.includes(hostHeader.toLowerCase())) {
    sendJson({ ok: false, error: `Host 头不被允许（${hostHeader || '缺失'}）：控制台只接受本机回环访问` }, 403);
    return;
  }
  const suppliedToken = String(url.searchParams.get('token') ?? req.headers['x-console-token'] ?? '');
  if (!auth.consoleTokenMatches(suppliedToken)) {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
      res.end('<!doctype html><meta charset="utf-8"><title>需要令牌</title><script>const t=prompt(\'请输入控制台访问令牌\');if(t)location.href=\'/?token=\'+encodeURIComponent(t);</script>');
    } else {
      sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
    }
    return;
  }
  const route = routes.get(req.method + ' ' + url.pathname);
  const token = req.headers['x-agent-token'];
  const caller: Caller = token ? { kind: 'session', token } :
    { kind: req.headers['x-agent-call'] === undefined ? 'console' : 'legacy' };
  if (caller.kind === 'session' && req.headers['x-agent-call'] !== undefined && !auth.isLiveAgentToken(token!)) {
    sendJson({ ok: false, error: '未授权：智能体调用携带的会话令牌无效' }, 403);
    return;
  }
  if (route && !route.callers.includes(caller.kind)) {
    if (caller.kind === 'session' && route.callers.length === 1 && route.callers[0] === 'console') {
      sendJson({ ok: false, code: 'CONSOLE_ONLY', error: '该接口仅控制台可用', hint: '请用设置页/控制台（x-console-token）；AI 请走对应的 v2 工具面' }, 403);
      return;
    }
    sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
    return;
  }
  if (!route && caller.kind === 'legacy'
      && !url.pathname.startsWith('/api/send/') && !url.pathname.startsWith('/api/images/')) {
    sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
    return;
  }
  if (req.method !== 'GET') {
    if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
      return;
    }
    if (req.headers.origin) {
      let host = '';
      try { host = new URL(req.headers.origin).host; } catch {}
      if (!allowedHosts.includes(host)) {
        sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
        return;
      }
    }
  }
  let body: ReturnType<typeof readJsonBody> | undefined;
  return { url, caller, route, sendJson, readBody: () => body ??= readJsonBody(req) };
}
