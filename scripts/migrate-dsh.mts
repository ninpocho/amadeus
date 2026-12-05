import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import yaml from 'js-yaml';
import { packageRoot, readObject, resolveAppPaths } from '../src/config.js';
import { hasCode, isRecord } from '../src/record.js';

const profile = 'desktop';
const {dshHome, installedDataDir} = resolveAppPaths();
const patch = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
const legacyIds = new Set([
  'amadeus-session', 'amadeus-text-tool', 'preset-amadeus-text', 'amadeus-bridge', 'amadeus-desktop',
]);

async function readOptional(filename: string): Promise<Buffer | undefined> {
  try {
    return await readFile(filename);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

async function migrate(): Promise<void> {
  const originalPatch = await readOptional(patch);
  const operations: unknown = yaml.load(originalPatch?.toString('utf8') ?? '') ?? [];
  if (!Array.isArray(operations)) throw new Error('Desktop 的 profile 补丁应为数组');
  const legacyConfigPath = path.join(packageRoot, 'config.json');
  const legacyConfig = await readOptional(legacyConfigPath);
  const writes = new Map<string, Buffer>();
  if (legacyConfig) {
    const config = await readObject(legacyConfigPath);
    const cwd = typeof config.sessionCwd === 'string' && config.sessionCwd || 'state/agents';
    config.sessionCwd = path.resolve(packageRoot, cwd);
    for (const filename of ['sessions.json', 'text-sessions.json', 'active-turn.json', 'desktop-startup.json']) {
      const data = await readOptional(path.join(packageRoot, 'state', filename));
      if (data) writes.set(path.join(installedDataDir, 'state', filename), data);
    }
    writes.set(path.join(installedDataDir, 'config.json'), Buffer.from(JSON.stringify(config, null, 2) + '\n'));
  }

  for (const [target, data] of writes) {
    const existing = await readOptional(target);
    if (existing && !existing.equals(data)) throw new Error('Amadeus 数据目录已有不同内容，无法自动合并');
  }
  for (const [target, data] of writes) {
    await mkdir(path.dirname(target), {recursive: true});
    try {
      await writeFile(target, data, {flag:'wx', mode:0o600});
    } catch (error) {
      if (!hasCode(error, 'EEXIST') || !(await readOptional(target))?.equals(data)) throw error;
    }
  }

  let removed = false;
  const updated = operations.flatMap((operation: unknown) => {
    if (!isRecord(operation) || !Array.isArray(operation.insert)) return [operation];
    const insert = operation.insert.filter((row: unknown) => !isRecord(row) ||
      typeof row.id !== 'string' || !legacyIds.has(row.id));
    removed ||= insert.length !== operation.insert.length;
    return insert.length || Object.keys(operation).length > 1 ? [{...operation, insert}] : [];
  });
  if (removed) {
    const backupDir = path.join(dshHome, '_backups', 'amadeus', profile);
    await mkdir(backupDir, {recursive:true});
    await copyFile(patch, path.join(backupDir, randomUUID() + '.yml'));
    const temporary = patch + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, yaml.dump(updated, {noRefs:true, lineWidth:-1}), {flag:'wx'});
    await rename(temporary, patch);
  }
  console.log('迁移完成，请从 DSH 插件管理器安装 Amadeus bundle。');
}

try {
  await migrate();
} catch (error) {
  console.error(error instanceof Error && error.message === 'Amadeus 数据目录已有不同内容，无法自动合并'
    ? error.message : '迁移失败，请检查本机数据目录与 Desktop profile');
  process.exitCode = 1;
}
