import { hasCode, isRecord } from '../src/record.js';
import path from 'node:path';
import os from 'node:os';
import { readFile, writeFile, copyFile, rename, mkdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import yaml from 'js-yaml';
import { groupPreset } from '../src/config.js';

const profile = process.argv[2];
if (!profile || !/^[\w-]+$/.test(profile)) throw new Error('用法：npm run setup:dsh -- <profile>');
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const directory = path.join(home, 'profiles', profile);
await stat(path.join(directory, 'package.json'));
const file = path.join(directory, 'cordis.patch.yml');
const built = new URL('../', import.meta.url);
const modulePath = (name: string) => new URL('dsh/' + name, built).href;
const rows: {id: string; name: string; config?: Record<string, unknown>}[] = [
  { id:'amadeus-session', name:modulePath('session.mjs') },
  { id:'amadeus-text-tool', name:'@deepseek-ai/dsh-mcp-client', config:{
    serverName:'amadeus', transport:'stdio', command:process.execPath, args:[fileURLToPath(new URL('src/mcp-snowluma-safe.js', built))],
  }},
  { id:'preset-amadeus-text', name:'@deepseek-ai/dsh-agent-preset', config:{
    id:groupPreset, name:'Amadeus QQ 群聊', description:'仅回应群内点名', order:10,
    plugins:[
      {id:'persona', name:'@deepseek-ai/dsh-persona', config:{
        prefix:'你在 QQ 群里。要回复时，使用 mcp__amadeus__qq_send_message，传本次回复凭据和文本。凭据只供工具使用。',
      }},
      {id:'amadeus-group-guard', name:modulePath('guard.mjs')},
      {id:'compaction', name:'cordis:group', group:true, isolate:{compaction:true}, config:[
        {id:'compaction-basic', name:'@deepseek-ai/dsh-compaction-basic'},
      ]},
    ],
  }},
];
if (profile === 'desktop') {
  rows.push({id: 'amadeus-desktop', name: new URL('../../dsh/settings/index.mjs', import.meta.url).href,
    config: {node: process.execPath}});
}

let original = '';
try { original = await readFile(file, 'utf8'); }
catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
const operations = yaml.load(original) ?? [];
if (!Array.isArray(operations)) throw new Error('profile patch 应为数组');
const managedIds = new Set(rows.map(row => row.id));
if (profile === 'desktop') managedIds.add('amadeus-bridge');
const keep = [];
for (const operation of operations as unknown[]) {
  if (!isRecord(operation) || !Array.isArray(operation.insert)) { keep.push(operation); continue; }
  const insert = operation.insert.filter((row: unknown) => !isRecord(row) || typeof row.id !== 'string' || !managedIds.has(row.id));
  if (insert.length || Object.keys(operation).length > 1) keep.push({...operation, insert});
}
const content = yaml.dump([...keep, {insert:rows}], {noRefs:true, lineWidth:-1});
if (original !== content) {
  if (original) {
    const backups = path.join(home, '_backups', 'amadeus', profile);
    await mkdir(backups, {recursive:true});
    await copyFile(file, path.join(backups, randomUUID() + '.yml'));
  }
  const temp = file + '.' + randomUUID() + '.tmp';
  await writeFile(temp, content, {flag:'wx'});
  await rename(temp, file);
}
console.log(profile === 'desktop'
  ? '已配置 Amadeus。重启 DSH Desktop 后将自动启动桥接。'
  : '已配置当前项目的 QQ 文本预设和工具。请重启 DSH。');
