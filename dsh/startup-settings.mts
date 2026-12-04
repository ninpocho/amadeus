import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readObject, stateDir } from '../src/config.js';
import { hasCode } from '../src/record.js';

const file = path.join(stateDir, 'desktop-startup.json');

export async function readAutoStart(): Promise<boolean> {
  try {
    const {autoStartSnowLuma} = await readObject(file);
    if (typeof autoStartSnowLuma !== 'boolean') throw new Error('Desktop 启动设置无效');
    return autoStartSnowLuma;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}

export async function saveAutoStart(autoStartSnowLuma: boolean): Promise<void> {
  await mkdir(stateDir, {recursive: true});
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify({autoStartSnowLuma}) + '\n', {flag: 'wx', mode: 0o600});
  await rename(temporary, file);
}
