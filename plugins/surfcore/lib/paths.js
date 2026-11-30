/**
 * 路径与运行环境解析（合体插件唯一入口）。
 *
 * 关键点：插件可能以 link: 方式装进 DSH profile。Node 对目录 junction 通常会把
 * import.meta.url 解析到真实路径，但不能假设；所以 QQBOT_ROOT 用「候选 + 探针」
 * 解析，而不是写死层级。探针必须同时看到 config.json 和 src/bridge.js。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findNodeExe } from '../../../src/node-path.js';

export { findNodeExe };

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = process.env.USERPROFILE || os.homedir();
export const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
export const STATE_DIR = path.join(DSH_HOME, 'surfcore');
export const BACKUP_DIR = path.join(STATE_DIR, 'backups');
export const AUDIT_LOG = path.join(STATE_DIR, 'audit.jsonl');
export const UNIFIED_FILE = path.join(STATE_DIR, 'config.json');
export const ALIGN_FILE = path.join(STATE_DIR, 'alignments.json');
export const CANDIDATE_FILE = path.join(STATE_DIR, 'align-candidates.json');
export const EXT_STATE_FILE = path.join(STATE_DIR, 'extensions.json');
export const PLUGIN_LOG = path.join(STATE_DIR, 'plugin.log');
export const BRIDGE_SUPERVISOR_LOG = path.join(STATE_DIR, 'bridge-supervisor.log');

const ROOT_CANDIDATES = [
  // 显式覆盖优先（多实例 / 桥接不在本仓库旁边时用）。
  process.env.SURFCORE_ROOT,
  process.env.SURFCORE_QQBOT_ROOT,
  // 默认布局：<surfcore>/plugins/surfcore/lib/paths.js
  path.resolve(PLUGIN_ROOT, '..', '..'),
  path.resolve(PLUGIN_ROOT, '..', '..', '..'),
  process.cwd(),
].filter(Boolean);

function looksLikeQqbotRoot(dir) {
  try {
    return fs.existsSync(path.join(dir, 'config.json')) && fs.existsSync(path.join(dir, 'src', 'bridge.js'));
  } catch {
    return false;
  }
}

export const QQBOT_ROOT = ROOT_CANDIDATES.find(looksLikeQqbotRoot) || path.resolve(PLUGIN_ROOT, '..', '..');
export const QQ_CONFIG = path.join(QQBOT_ROOT, 'config.json');
export const QQ_CONFIG_EXAMPLE = path.join(QQBOT_ROOT, 'config.example.json');
export const QQ_STATE_DIR = path.join(QQBOT_ROOT, 'state');
export const QQ_ACTIVITY_LOG = path.join(QQ_STATE_DIR, 'qq-activity.log');
export const QQ_BRIDGE_LOG = path.join(QQ_STATE_DIR, 'bridge.log');
export const QQ_LOCK_FILE = path.join(QQ_STATE_DIR, 'bridge.lock');
export const PLATFORM_DIR = path.join(PLUGIN_ROOT, 'platforms');
export const EXTENSIONS_DIR = path.join(PLUGIN_ROOT, 'extensions');

export function ensureDirs() {
  for (const dir of [STATE_DIR, BACKUP_DIR, QQ_STATE_DIR]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }
}

/** 真 node.exe（Electron 的 process.execPath 是 Harness.exe，跑不了部分脚本）。 */
/** 真 node.exe：统一从 src/node-path.js 解析（含 DSH Desktop 安装目录）。 */

export function maskPath(input) {
  let text = String(input ?? '');
  try {
    if (DSH_HOME) text = text.split(DSH_HOME).join('$DSH_HOME');
    if (HOME) text = text.split(HOME).join('%USERPROFILE%');
    text = text.replace(/[A-Za-z]:\\Users\\[^\\/]+/g, '%USERPROFILE%');
  } catch {}
  return text;
}
