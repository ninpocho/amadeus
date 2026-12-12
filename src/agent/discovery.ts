import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isRecord } from '../record.js';

const execFileAsync = promisify(execFile);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DISCOVERY_TIMEOUT_MS = 8_000;
const PROBE_TIMEOUT_MS = 2_000;

const WINDOWS_LISTENERS = [
  "$ErrorActionPreference = 'Stop'",
  "$dshIds = @(Get-Process | Where-Object ProcessName -Match 'dsh|harness' | Select-Object -ExpandProperty Id)",
  'if ($dshIds.Count -eq 0) { return }',
  'Get-NetTCPConnection -State Listen | Where-Object {',
  "  $_.OwningProcess -in $dshIds -and $_.LocalAddress -in @('127.0.0.1', '::1')",
  "} | ForEach-Object { '{0}|{1}' -f $_.LocalAddress, $_.LocalPort }",
].join('\n');

function loopbackUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  const url = URL.parse(value);
  if (!url || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) return;
  if (url.protocol === 'http:' || url.protocol === 'https:') return url;
}

export function isLoopbackBaseUrl(value: unknown): value is string {
  return loopbackUrl(value) !== undefined;
}

export async function discoverDshBaseUrl(): Promise<string | null> {
  if (process.platform !== 'win32') return null;

  let stdout: string;
  try {
    ({stdout} = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LISTENERS], {
      windowsHide: true,
      timeout: DISCOVERY_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    }));
  } catch {
    return null;
  }

  const candidates = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(127\.0\.0\.1|::1)\|(\d{1,5})$/u.exec(line.trim());
    if (!match) continue;
    const [, address, port] = match;
    const host = address === '::1' ? '[::1]' : address;
    const url = loopbackUrl('http://' + host + ':' + port);
    if (url && port !== '0') candidates.add(url.origin);
  }

  for (const origin of candidates) {
    if (await probeDshBaseUrl(origin)) return origin;
  }
  return null;
}

export async function probeDshBaseUrl(baseUrl: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const url = loopbackUrl(baseUrl);
  if (!url) return false;

  for (const path of ['/api/status', '/']) {
    try {
      const response = await fetch(new URL(path, url.origin), {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      try {
        if (response.status === 401) return true;
        if (response.status !== 200) continue;
        if (/\bdsh\b/iu.test(response.headers.get('server') ?? '')) return true;
        if (path !== '/api/status') continue;

        const status: unknown = await response.json();
        if (isRecord(status) && ('modelConnection' in status || 'latestEventCursor' in status || 'sessions' in status)) {
          return true;
        }
      } finally {
        if (!response.bodyUsed) await response.body?.cancel();
      }
    } catch {
      continue;
    }
  }
  return false;
}
