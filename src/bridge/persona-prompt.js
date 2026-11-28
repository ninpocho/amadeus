import fs from 'node:fs';
import path from 'node:path';
import { GEN1_ROLE_LINE_RE, selectRoleText } from '../role-card.js';
import { buildPersonaIdentity, personaNameFromCard } from '../persona-identity.js';
import { composePersonaLayers, personaSceneFromKey } from '../persona-layers.js';

export function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

export function createPersonaPrompt({
  rolesDir, roleStateFile, readRoleState, activePersonaFile, readPersonaLayerText,
  readInjectionMode, getIdentity, getMaxChars,
}) {
  let roleHintCache = { key: '', raw: '' };
  // 原始人格卡（按 mtime 缓存，不截断）。
  function roleRawContent() {
    try {
      // 角色人格系统：当前角色包里的人格卡优先，不与 roles/*.md 混读。
      const characterPersona = activePersonaFile();
      if (characterPersona) {
        const stat = fs.statSync(characterPersona);
        const cacheKey = `character:${characterPersona}:${stat.mtimeMs}:${stat.size}`;
        if (roleHintCache.key === cacheKey) return roleHintCache.raw;
        const raw = fs.readFileSync(characterPersona, 'utf8');
        roleHintCache = { key: cacheKey, raw };
        return raw;
      }
      const rs = readRoleState();
      if (!rs.role) return '';
      // current-role.json 可以手动编辑，解析后的路径必须在 roles 目录内。
      const safeName = sanitizeRoleName(rs.role);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(rolesDir, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(rolesDir) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const stateStat = fs.statSync(roleStateFile);
      const roleStat = fs.statSync(roleFile);
      // 名称区分角色切换，大小检测同一时间戳下长度变化的编辑。
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }

  function defaultMode() {
    return readInjectionMode() === 'split' ? 'tone' : 'full';
  }

  function render(mode, key, personaMode = defaultMode()) {
    const split = personaMode === 'tone';
    const core = split ? roleRawContent() : (readPersonaLayerText('full') || roleRawContent());
    const sceneId = personaSceneFromKey(key);
    const scene = split && sceneId ? readPersonaLayerText('scene', sceneId) : '';
    const daily = split ? readPersonaLayerText('daily') : '';
    const tone = split ? readPersonaLayerText('tone') : '';
    const { owner, fallbackName } = getIdentity();
    const name = personaNameFromCard(roleRawContent(), fallbackName);
    const identity = buildPersonaIdentity({ name, owner });
    return composePersonaLayers({
      core, scene, daily, tone, identity, personaMode, mode, maxChars: getMaxChars(), sceneId,
    }).text;
  }

  function forPurpose() {
    let core = '';
    const file = activePersonaFile();
    if (file) {
      try { core = fs.readFileSync(file, 'utf8').trim(); } catch {}
    }
    // 目的机制沿用主卡和语气层，适配旧文件布局。
    if (!core) {
      try { core = String(roleRawContent() ?? '').trim(); } catch {}
    }
    const coreText = selectRoleText(core, 'v2');
    const toneText = selectRoleText(readPersonaLayerText('tone'), 'v2');
    // 目的/主动搭话也要带语气层；tone 与 core 相同则只留一份。
    return [...new Set([coreText, toneText].filter(Boolean))].join('\n\n');
  }

  return { defaultMode, render, forPurpose };
}

export function isCjkLikeChar(ch) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return (
    (code >= 0x4E00 && code <= 0x9FFF) ||
    (code >= 0x3400 && code <= 0x4DBF) ||
    (code >= 0xF900 && code <= 0xFAFF) ||
    (code >= 0x3000 && code <= 0x303F)
  );
}

// 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
// 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
// 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
function convertExampleSpacesToComma(line) {
  const chars = Array.from(String(line ?? ''));
  const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ' || ch === '\t') {
      const prev = chars[i - 1];
      const next = chars[i + 1];
      const prevCjk = !!prev && isCjkLikeChar(prev);
      const nextCjk = !!next && isCjkLikeChar(next);
      const prevBlocked = !!prev && NO_REPLACE.has(prev);
      const nextBlocked = !!next && NO_REPLACE.has(next);
      if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
        out += '，';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function formatGroupPersonaHint(raw) {
  // qq_get_prompt 沿用未加模式标记的旧卡片兼容。
  if (!raw) return '';
  const lines = raw.split('\n');
  const kept = [];
  let inExampleSection = false;
  for (const line of lines) {
    if (/^##\s*.*回复示例/.test(line)) {
      inExampleSection = true;
      // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
      kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
      continue;
    }
    if (inExampleSection && /^##\s/.test(line)) {
      inExampleSection = false;
    }
    if (inExampleSection) {
      kept.push(convertExampleSpacesToComma(line));
    } else if (!GEN1_ROLE_LINE_RE.test(line)) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}
