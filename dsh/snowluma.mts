import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Config } from '../src/config.js';
import { getOneBotAccount } from '../src/platform/onebot-account.js';
import { isLoopbackBaseUrl } from '../src/agent/discovery.js';
import { isRecord } from '../src/record.js';
import { readSnowLumaPassword } from './windows-credentials.mjs';
import { httpFailure, OperationError } from '../src/failure.js';
import { logFailure } from '../src/log.js';

export type SnowLumaStatus = 'idle' | 'starting' | 'waiting-account' | 'waiting-onebot' | 'verified'
  | 'configuration' | 'authentication' | 'two-factor' | 'credential-store' | 'wrong-account'
  | 'ambiguous-account' | 'timeout' | 'failed';
type AuthenticationFailure = 'authentication' | 'two-factor';

const processes = z.object({
  list: z.array(z.object({
    pid: z.number().int().positive().max(4194304),
    uin: z.union([z.string(), z.number()]).nullish(),
    loggedIn: z.boolean(),
    status: z.string(),
    account: z.object({uin: z.union([z.string(), z.number()])}).nullish(),
  })),
});
const login = z.object({
  success: z.literal(true),
  token: z.string().min(1),
  mustChangePassword: z.literal(false),
});
const publicUi = z.object({
  appearance: z.object({
    customCss: z.string().optional(),
  }).passthrough(),
});

export function isSnowLumaPublicUi(payload: unknown): boolean {
  return publicUi.safeParse(payload).success;
}

async function request(origin: string, route: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
  return fetch(new URL(route, origin), {
    ...init,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
}

async function webUiAvailable(origin: string, signal: AbortSignal): Promise<boolean> {
  let response: Response;
  try {
    response = await request(origin, '/api/ui/public', signal);
  } catch {
    signal.throwIfAborted();
    return false;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new OperationError('check_snowluma_console', httpFailure(response.status));
  }
  const parsed = publicUi.safeParse(await response.json());
  if (!parsed.success) {
    throw new OperationError('check_snowluma_console', 'invalid_response', {cause: parsed.error});
  }
  return true;
}

async function launch(installDir: string, signal: AbortSignal): Promise<void> {
  const executable = path.join(installDir, 'node.exe');
  const entry = path.join(installDir, 'index.mjs');
  const files = await Promise.all([stat(executable), stat(entry)]);
  if (!files.every(file => file.isFile())) throw new Error('SnowLuma 启动文件无效');
  signal.throwIfAborted();
  const child = spawn(executable, [entry], {
    cwd: installDir,
    env: {...process.env, SNOWLUMA_HOOK_AUTOLOAD: '0'},
    stdio: 'ignore',
    windowsHide: true,
  });
  await once(child, 'spawn');
  child.unref();
}

async function ensureWebUi(config: Config['snowStartup'], signal: AbortSignal): Promise<boolean> {
  if (!isLoopbackBaseUrl(config.webUiUrl)) return false;
  if (await webUiAvailable(config.webUiUrl, signal)) return true;
  if (process.platform !== 'win32' || !path.isAbsolute(config.installDir)) return false;
  await launch(config.installDir, signal);
  do {
    await sleep(1_000, undefined, {signal});
  } while (!await webUiAvailable(config.webUiUrl, signal));
  return true;
}

async function authenticate(origin: string, password: string, signal: AbortSignal): Promise<
  {token: string} | {error: AuthenticationFailure}
> {
  const response = await request(origin, '/api/login', signal, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({password}),
  });
  const payload: unknown = await response.json().catch(() => undefined);
  if (isRecord(payload) && payload.needsTotp === true) return {error: 'two-factor'};
  const credentials = login.safeParse(payload);
  if (!response.ok || !credentials.success) return {error: 'authentication'};
  return {token: credentials.data.token};
}

export async function verifySnowLumaPassword(
  config: Config['snowStartup'],
  password: string,
  signal: AbortSignal,
): Promise<AuthenticationFailure | 'configuration' | undefined> {
  if (!await ensureWebUi(config, signal)) return 'configuration';
  const result = await authenticate(config.webUiUrl, password, signal);
  if ('error' in result) return result.error;
}

export async function startSnowLuma(
  config: Config,
  report: (status: SnowLumaStatus) => void,
  cancellation: AbortSignal,
): Promise<SnowLumaStatus> {
  const {bot} = config.snow;
  const {webUiUrl, webUiPassword} = config.snowStartup;
  if (!bot || !isLoopbackBaseUrl(webUiUrl) || !isLoopbackBaseUrl(config.snow.httpUrl)) return 'configuration';
  const wsUrl = URL.parse(config.snow.wsUrl);
  if (!wsUrl || !['ws:', 'wss:'].includes(wsUrl.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(wsUrl.hostname)) return 'configuration';

  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(90_000)]);
  try {
    const account = await getOneBotAccount(config.snow, signal);
    if (account) return account === bot ? 'verified' : 'wrong-account';
    report('starting');
    if (!await ensureWebUi(config.snowStartup, signal)) return 'configuration';
    let password;
    try {
      password = await readSnowLumaPassword(webUiUrl) ?? webUiPassword;
    } catch (error) {
      logFailure('error', 'snowluma_credentials_load_failed', 'read_snowluma_credentials', error);
      return 'credential-store';
    }
    if (!password) return 'authentication';
    const credentials = await authenticate(webUiUrl, password, signal);
    if ('error' in credentials) return credentials.error;
    const headers = {authorization: 'Bearer ' + credentials.token};
    const requested = new Set<number>();
    for (;;) {
      const account = await getOneBotAccount(config.snow, signal);
      if (account) return account === bot ? 'verified' : 'wrong-account';

      const response = await request(webUiUrl, '/api/processes', signal, {headers});
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        return 'authentication';
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new OperationError('list_snowluma_processes', httpFailure(response.status));
      }
      const {list} = processes.parse(await response.json());
      const candidates = list.filter(process => String(process.loggedIn ? process.uin : process.account?.uin) === bot);
      if (candidates.length > 1) return 'ambiguous-account';
      const candidate = candidates[0];
      report(candidate ? 'waiting-onebot' : 'waiting-account');
      if (candidate && !candidate.loggedIn && !requested.has(candidate.pid) && candidate.status === 'available') {
        const result = await request(webUiUrl, '/api/processes/' + candidate.pid + '/load', signal, {method: 'POST', headers});
        if (!result.ok) {
          await result.body?.cancel();
          throw new OperationError('load_snowluma_process', httpFailure(result.status));
        }
        const payload = z.object({success: z.literal(true)}).safeParse(await result.json());
        if (!payload.success) throw new OperationError('load_snowluma_process', 'invalid_response', {cause: payload.error});
        requested.add(candidate.pid);
      }
      await sleep(1_500, undefined, {signal});
    }
  } catch (error) {
    if (cancellation.aborted) return 'idle';
    logFailure('warn', 'snowluma_start_failed', 'start_snowluma', signal.aborted ? signal.reason : error);
    return signal.aborted ? 'timeout' : 'failed';
  }
}
