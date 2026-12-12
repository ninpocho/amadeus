import path from 'node:path';
import { writeAtomicFile } from '../src/atomic-file.js';
import { readObject, resolveAppPaths } from '../src/config.js';
import { hasCode } from '../src/record.js';

function settingsFile(): string {
  return path.join(resolveAppPaths().stateDir, 'desktop-startup.json');
}

export async function readAutoStart(): Promise<boolean> {
  try {
    const {autoStartSnowLuma} = await readObject(settingsFile());
    if (typeof autoStartSnowLuma !== 'boolean') throw new Error('Desktop 启动设置无效');
    return autoStartSnowLuma;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}

export async function saveAutoStart(autoStartSnowLuma: boolean): Promise<void> {
  await writeAtomicFile(settingsFile(), JSON.stringify({autoStartSnowLuma}) + '\n');
}
