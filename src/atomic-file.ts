import { randomUUID } from 'node:crypto';
import { link, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { hasCode } from './record.js';

const RENAME_RETRY_DELAYS_MS = [15, 30, 60];

export interface AtomicWriteOptions {
  mode?: number;
  signal?: AbortSignal;
  exclusive?: boolean;
}

async function renameWithRetry(source: string, target: string, signal?: AbortSignal): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const retryable = hasCode(error, 'EPERM') || hasCode(error, 'EBUSY');
      if (!retryable || attempt >= RENAME_RETRY_DELAYS_MS.length) throw error;
      await sleep(RENAME_RETRY_DELAYS_MS[attempt], undefined, {signal});
    }
  }
}

/**
 * Atomically writes `data` to `file` using an exclusive sibling temp file and rename/link.
 * State ownership:
 * - Bridge child owns writes to `text-sessions.json`, `active-turn.json`, `persona/last-good.json`, `persona/sessions/*`.
 * - Desktop host owns writes to `desktop-startup.json` (and legacy `webUiPassword` removal in `config.json`).
 */
export async function writeAtomicFile(
  file: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const {mode = 0o600, signal, exclusive = false} = options;
  signal?.throwIfAborted();
  await mkdir(path.dirname(file), {recursive: true});
  signal?.throwIfAborted();
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, data, {flag: 'wx', mode, signal});
    signal?.throwIfAborted();
    if (exclusive) await link(temporary, file);
    else await renameWithRetry(temporary, file, signal);
  } finally {
    await rm(temporary, {force: true}).catch(() => {});
  }
}
