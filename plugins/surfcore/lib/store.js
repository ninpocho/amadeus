/**
 * 统一配置存储层。
 *
 * 设计原则（很重要）：
 *   · **不搬家**：QQ 仍然读 <surfcore>/config.json，合体插件只是把它装进同一个窗口，
 *     不制造第二份真相。
 *   · **跨域设置**单独放 ~/.dsh/surfcore/config.json（记忆同步、身份对齐、
 *     扩展与平台接入）。
 *   · 每次写入前自动备份；写入是原子的（临时文件 + rename）。
 *   · 读给 UI 的配置会脱敏；保存时 `********` 表示“保持原值”。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BACKUP_DIR, DSH_HOME, HOME, PLUGIN_ROOT, QQBOT_ROOT, QQ_CONFIG,
  QQ_CONFIG_EXAMPLE, UNIFIED_FILE, ensureDirs,
} from './paths.js';
import { DEFAULT_QQ_FISH_GUARD, normalizeQqFishGuard } from '../../../src/fish-guard.js';
import { adminFromQqConfig, adminFromSources, normalizeAdmin } from '../../../src/admin-identity.js';
import { DEFAULT_MEMORY_CARD_CONFIG, normalizeMemoryCardConfig } from '../../../src/memory-card.js?rev=20261128-memory3';
import { DEFAULT_VECTOR_MEMORY_CONFIG, normalizeVectorMemoryConfig } from '../../../src/vector-memory.js';
import { updateConfig } from '../../../src/bridge/fs-store.js';
import { fileStamp, isStale } from '../../../src/config-stamps.js';

export const MASK = '********';

export const DEFAULT_UNIFIED = {
  version: 1,
  qqbotRoot: QQBOT_ROOT,
  bridge: {
    autoStart: false,
    startupNotify: true,
    consoleBase: 'http://127.0.0.1:3100',
    startScript: 'start.bat',
  },
  persona: {
    // 留空 = 自动取 roles/ 下第一张 .md；新用户不需要改代码，也不需要叫某个固定名字。
    file: '',
  },
  // 管理员身份：唯一真相在合体层，保存时投影到 QQ config.json 的 ownerQQ / admin。
  // 默认先留空：升级后 readAll() 会用旧字段推导，不需要用户重填。
  admin: {
    qq: '',
    displayName: '',
  },
  memory: {
    // 读哪一套：narrative = 叙事记忆（衰减卡 + 全量卡）；vector = 向量记忆。
    // 两个存储各自继续写入，这里只影响读取/注入路径（2026-11-02 用户要求）。
    mode: 'narrative',
    privacy: {
      blockPrivateMessages: true,
      blockSecrets: true,
      blockPii: true,
      blockContact: true,
      dropUnsafeLines: true,
      audit: true,
      maxAuditEntries: 500,
    },
  },
  alignment: {
    enabled: true,
    priority: 'override-sync',
    injectInQQ: true,
    autoDetect: true,
    requireApproval: true,
    maxEntries: 200,
  },
  // 记忆卡（角色的长期记忆）：和角色卡分开——角色卡基本不变，记忆卡每天变。
  // 默认值与 src/memory-card.js 的 DEFAULT_MEMORY_CARD_CONFIG 保持同一份，避免两处漂移。
  memoryCard: {
    ...DEFAULT_MEMORY_CARD_CONFIG,
    injectMaxChars: { ...DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars },
  },
  // 向量记忆（独立存储）：与 memoryCard 并列，各自有开关；memory.mode 决定读哪套。
  vectorMemory: { ...DEFAULT_VECTOR_MEMORY_CONFIG, packLinks: { ...DEFAULT_VECTOR_MEMORY_CONFIG.packLinks } },
  extensions: { enabled: true, disabled: [] },
  platforms: {
    enabled: ['qq'],
    planned: ['tieba'],
    // QQ 启动开关：这是「是否启动」的唯一真相——关掉后插件不会自动拉起，
    // 也不会把它带进「一键启动」。
    // QQ 的旧开关 bridge.autoStart 只用于升级迁移，保存时会镜像回这个值。
    start: { qq: true },
    // 一键启动默认隐藏命令行窗口（SnowLuma/批处理的黑框）；用户可取消勾选恢复旧行为。
    hideConsoles: true,
  },
  ui: { activeTab: 'overview', showAdvanced: false },
  // 组件更新（2026-10-26）：检查 Amadeus 本体 / 用户登记的扩展。
  // 只做 git 快进；`components` 里可以自己加 `{id,name,dir,branch}` 把别的仓库纳入检查。
  updates: {
    enabled: true,
    checkOnStart: true,
    startDelayMs: 20000,
    intervalMs: 21600000,
    components: [],
    voice: { localVersionUrl: '', cloudVersionUrl: '' },
  },
};

export const SECRET_PATHS = new Set([
  'dsh.authToken',
  'snowluma.accessToken',
  'webSearch.apiKey',
  'consoleToken',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 深度合并：对象递归，数组/标量直接替换；拒绝原型污染键。 */
export function deepMerge(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (isPlainObject(value)) out[key] = deepMerge(out[key], value);
    else out[key] = clone(value);
  }
  return out;
}

export function getPath(object, parts) {
  let cur = object;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setPath(object, parts, value) {
  let cur = object;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!isPlainObject(cur[key])) cur[key] = {};
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = value;
}

export function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeTextAtomic(file, text, { mode = 0o600 } = {}) {
  ensureDirs();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function writeJsonAtomic(file, value, options) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * 从备份文件名解析“来源标签”。
 *
 * 写文件时是：`${label}-${ISO时间戳去冒号点}${ext}`
 * 例：`memory-card-2026-10-31T10-01-25-880Z.json`
 * 注意时间戳内部也有 `-`，所以不能再用 `[^-]+`；扩展名也必须先剥掉。
 * 无法识别的文件返回 null，避免把用户放进 backups 的无关文件当备份删掉。
 */
export function backupGroupOf(name) {
  const base = path.basename(String(name ?? ''));
  const stem = base.slice(0, base.length - path.extname(base).length);
  const match = stem.match(/^(.*)-(\d{4}-\d{2}-\d{2}T[\d-]+Z)$/);
  return match ? match[1] : null;
}

export function backupFile(file, label) {
  try {
    if (!fs.existsSync(file)) return null;
    ensureDirs();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safe = String(label || path.basename(file)).replace(/[^A-Za-z0-9_.\-\u4e00-\u9fa5]/g, '_');
    const dest = path.join(BACKUP_DIR, `${safe}-${stamp}${path.extname(file) || '.json'}`);
    fs.copyFileSync(file, dest);
    pruneBackups();
    return dest;
  } catch (error) {
    // 备份失败不能静默：调用方可能继续写主文件，用户需要知道没有恢复点。
    console.error(`[surfcore] 备份失败 ${path.basename(file)}: ${error?.message ?? error}`);
    return null;
  }
}

export function pruneBackups(keep = 40, dir = BACKUP_DIR) {
  const removed = [];
  const errors = [];
  try {
    // 2026-10-22 审计：旧版是「全局只留 40 条」，而「全部备份」一次就写 8 份，
    // 点 5 次就会把 persona / config 的唯一历史副本挤掉。改为**按来源分别保留**。
    const groups = new Map();
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch { continue; }
      const label = backupGroupOf(name);
      if (!label) continue; // 非本模块生成的备份，不擅自删除
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push({ full, mtime });
    }
    const limit = Math.max(1, Math.floor(Number(keep) || 40));
    for (const list of groups.values()) {
      list.sort((a, b) => b.mtime - a.mtime);
      for (const item of list.slice(limit)) {
        try {
          fs.unlinkSync(item.full);
          removed.push(item.full);
        } catch (error) {
          errors.push({ file: item.full, error: error?.message ?? String(error) });
        }
      }
    }
  } catch (error) {
    errors.push({ file: dir, error: error?.message ?? String(error) });
  }
  if (errors.length) {
    console.warn(`[surfcore] 备份轮转有 ${errors.length} 个文件清理失败：${errors[0].error}`);
  }
  return { removed, errors };
}

export function listBackups(limit = 30) {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .map((name) => {
        const full = path.join(BACKUP_DIR, name);
        const stat = fs.statSync(full);
        return { name, bytes: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);
  } catch {
    return [];
  }
}

function exampleDefaults() {
  return readJson(QQ_CONFIG_EXAMPLE, {}) ?? {};
}

function removeRetiredStickerConfig(config) {
  if (!isPlainObject(config.socialV2)) return;
  delete config.socialV2.sticker;
  if (!isPlainObject(config.socialV2.tools)) return;
  for (const flag of ['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']) {
    delete config.socialV2.tools[flag];
  }
}

/** QQ 配置：模板默认值 + 用户文件。只用于展示/合并，不改文件。 */
export function readQqConfig() {
  const defaults = exampleDefaults();
  const user = readJson(QQ_CONFIG, {}) ?? {};
  const config = deepMerge(defaults, user);
  removeRetiredStickerConfig(config);
  if (isPlainObject(config.admin)) config.admin = adminFromQqConfig(config);
  return { config, hasUserFile: Object.keys(user).length > 0 };
}

/**
 * 平台启动开关的归一/迁移（纯函数，给单测与 readUnified 共用）。
 *
 * 优先级：显式 `platforms.start.qq` > 旧的 `bridge.autoStart` >
 * 旧的 `platforms.enabled` 数组 > 默认值。
 * 旧 `platforms.enabled` 一直只是元数据，不能压过用户真正拨过的
 * `bridge.autoStart`，否则迁移时老用户「QQ 自动启动开着」会被默认数组吞掉。
 *
 * 为什么要迁移：2026-10-24 之前 QQ 的自动启动是 `bridge.autoStart`（默认 false）。
 * 直接换新字段会让老用户的显式选择丢失；这里按旧字段推导一次，
 * 用户下一次保存就落到新字段，之后不再看旧字段。
 */
export function platformStartsFrom(user = {}) {
  const explicit = isPlainObject(user?.platforms?.start) ? user.platforms.start : {};
  const enabled = Array.isArray(user?.platforms?.enabled) ? user.platforms.enabled.map(String) : null;
  const legacyAutoStart = isPlainObject(user?.bridge) && typeof user.bridge.autoStart === 'boolean'
    ? user.bridge.autoStart
    : null;
  const fromEnabled = (id, fallback) => (enabled ? enabled.includes(id) : fallback);
  return {
    qq: typeof explicit.qq === 'boolean'
      ? explicit.qq
      : (legacyAutoStart !== null ? legacyAutoStart : fromEnabled('qq', true)),
  };
}

export function readUnified() {
  const user = readJson(UNIFIED_FILE, {}) ?? {};
  const config = deepMerge(DEFAULT_UNIFIED, user);
  config.admin = normalizeAdmin(config.admin);
  config.persona = { file: String(config.persona?.file ?? '') };
  config.platforms = isPlainObject(config.platforms) ? config.platforms : {};
  config.platforms.start = platformStartsFrom(user);
  return {
    config,
    hasUserFile: Object.keys(user).length > 0,
    // 用户文件里是否**明确写过** admin。决定「空值」是显式清空还是还没配置：
    // readUnified() 会合并 DEFAULT_UNIFIED，合并结果里 admin 永远存在（默认空串），
    // 只看合并值会把升级后的旧字段（ownerQQ / owner.mid）永远当不存在。
    hasAdmin: isPlainObject(user.admin),
  };
}

export function normalizeIdList(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,，;；]+/);
  return [...new Set(list.map((item) => String(item ?? '').trim()).filter((item) => /^\d{4,15}$/.test(item)))];
}

function finiteNumber(value, fallback, min, max, { integer = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : clamped;
}

/** 保存前校正 QQ 配置的范围和类型，并清除已退役的设置。 */
export function normalizeQqConfig(input) {
  const cfg = clone(input ?? {});
  removeRetiredStickerConfig(cfg);
  cfg.allow = isPlainObject(cfg.allow) ? cfg.allow : {};
  cfg.deny = isPlainObject(cfg.deny) ? cfg.deny : {};
  cfg.allow.private = normalizeIdList(cfg.allow.private);
  cfg.allow.groups = normalizeIdList(cfg.allow.groups);
  // deny.users = 人的黑名单（无论什么群/私聊都不响应）。保存前收敛成纯数字串数组，
  // 与桥接侧 senderBlocked() 的比较口径一致（否则 " 123 " / 123 这种写法会静默失效）。
  cfg.deny.users = normalizeIdList(cfg.deny.users);
  cfg.deny.private = normalizeIdList(cfg.deny.private);
  cfg.deny.groups = normalizeIdList(cfg.deny.groups);
  cfg.allowAllWhenEmpty = cfg.allowAllWhenEmpty === true;
  cfg.ownerQQ = cfg.ownerQQ == null || cfg.ownerQQ === '' ? null : normalizeIdList([cfg.ownerQQ])[0] ?? null;
  if (isPlainObject(cfg.admin)) cfg.admin = adminFromQqConfig(cfg);
  cfg.consolePort = finiteNumber(cfg.consolePort, 3100, 1024, 65535, { integer: true });
  cfg.sendDelayMs = finiteNumber(cfg.sendDelayMs, 300, 0, 60_000, { integer: true });
  cfg.questionTimeoutMs = finiteNumber(cfg.questionTimeoutMs, 300_000, 10_000, 3_600_000, { integer: true });
  cfg.fishGuard = normalizeQqFishGuard(cfg.fishGuard ?? DEFAULT_QQ_FISH_GUARD);
  cfg.role = isPlainObject(cfg.role) ? cfg.role : {};
  cfg.role.maxInjectChars = finiteNumber(cfg.role.maxInjectChars, 6000, 1000, 20_000, { integer: true });

  if (isPlainObject(cfg.socialV2)) {
    cfg.socialV2.initialPromptMaxChars = finiteNumber(cfg.socialV2.initialPromptMaxChars, 2000, 100, 8000, { integer: true });
    if (isPlainObject(cfg.socialV2.media)) {
      cfg.socialV2.media.maxBytes = finiteNumber(cfg.socialV2.media.maxBytes, 8 * 1024 * 1024, 1024 * 1024, 64 * 1024 * 1024, { integer: true });
      cfg.socialV2.media.maxPixels = finiteNumber(cfg.socialV2.media.maxPixels, 64_000_000, 1_000_000, 256_000_000, { integer: true });
      cfg.socialV2.media.maxCount = finiteNumber(cfg.socialV2.media.maxCount, 5, 1, 20, { integer: true });
    }
    if (isPlainObject(cfg.socialV2.tools)) {
      for (const [key, value] of Object.entries(cfg.socialV2.tools)) cfg.socialV2.tools[key] = value === true;
    }
  }
  return cfg;
}

/** 读给 UI：把秘密替换为 ********。 */
export function redactForUi(value, prefix = '') {
  if (Array.isArray(value)) return value.map((item, index) => redactForUi(item, `${prefix}[${index}]`));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out[key] = SECRET_PATHS.has(next) && item ? MASK : redactForUi(item, next);
    }
    return out;
  }
  return value;
}

/** 保存时把 ******** 还原成旧值；空串表示用户明确要清空。 */
export function restoreMaskedSecrets(incoming, current, prefix = '') {
  if (!isPlainObject(incoming)) return clone(incoming);
  const out = {};
  for (const [key, value] of Object.entries(incoming)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (SECRET_PATHS.has(next) && value === MASK) {
      out[key] = getPath(current, next.split('.'));
      continue;
    }
    out[key] = isPlainObject(value) ? restoreMaskedSecrets(value, current, next) : clone(value);
  }
  return out;
}

export function readAll() {
  const qq = readQqConfig();
  const unified = readUnified();
  // 管理员只有一个真相入口：合体层还没写 admin 时，用旧字段（ownerQQ）
  // 推导出来给 UI 看；用户下一次保存就会把它落到合体层。
  const admin = adminFromSources({
    unified: unified.hasAdmin ? unified.config : { ...unified.config, admin: undefined },
    qq: qq.config,
  });
  const unifiedWithAdmin = { ...unified.config, admin: normalizeAdmin(admin) };
  return {
    qq: redactForUi(qq.config),
    unified: unifiedWithAdmin,
    hasUserFile: { qq: qq.hasUserFile, unified: unified.hasUserFile },
  };
}

export function saveQqConfig(incoming, { baseStamp } = {}) {
  return updateConfig(QQ_CONFIG, (file) => {
    if (isStale(baseStamp, fileStamp(QQ_CONFIG))) {
      throw Object.assign(new Error('QQ 配置已被别处修改，请重新读取后再保存'), { code: 'CONFIG_STALE' });
    }
    const current = deepMerge(exampleDefaults(), file);
    const restored = restoreMaskedSecrets(incoming, current);
    const next = normalizeQqConfig(deepMerge(current, restored));
    const backup = backupFile(QQ_CONFIG, 'qq-config');
    for (const key of Object.keys(file)) {
      if (!Object.hasOwn(next, key)) delete file[key];
    }
    Object.assign(file, next);
    return { config: redactForUi(next), backup };
  }, { create: true });
}

export function saveUnified(incoming) {
  const current = readUnified().config;
  const next = deepMerge(current, clone(incoming ?? {}));
  next.admin = normalizeAdmin(next.admin);
  next.version = 1;
  next.persona = { file: String(next.persona?.file ?? '') };
  // 记忆卡上限必须按引擎的边界收敛：否则输入 999999 会原样落盘，界面显示 999999、
  // 实际注入/容量按 100000 算，用户会以为「改了没生效」。
  next.memoryCard = normalizeMemoryCardConfig(next.memoryCard);
  next.vectorMemory = normalizeVectorMemoryConfig(next.vectorMemory);
  next.memory = isPlainObject(next.memory) ? next.memory : {};
  next.memory.mode = next.memory.mode === 'vector' ? 'vector' : 'narrative';
  // 平台启动开关：只收布尔，缺省 true。旧字段 bridge.autoStart 同步镜像一次，
  // 让「降级回旧版」或手工读配置的人看到同一份选择（新代码只认 platforms.start）。
  next.platforms = isPlainObject(next.platforms) ? next.platforms : {};
  const start = isPlainObject(next.platforms.start) ? next.platforms.start : {};
  next.platforms.start = {
    qq: start.qq !== false,
  };
  next.platforms.hideConsoles = next.platforms.hideConsoles === true;
  next.bridge = isPlainObject(next.bridge) ? next.bridge : {};
  next.bridge.autoStart = next.platforms.start.qq;
  const backup = backupFile(UNIFIED_FILE, 'unified-config');
  writeJsonAtomic(UNIFIED_FILE, next);
  return { config: next, backup };
}

export function pathSummary() {
  return {
    pluginRoot: PLUGIN_ROOT,
    qqbotRoot: QQBOT_ROOT,
    qqConfig: QQ_CONFIG,
    unifiedConfig: UNIFIED_FILE,
    dshHome: DSH_HOME,
    home: HOME,
  };
}
