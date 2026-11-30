import fs from 'node:fs';
import { buildPersonaIdentity, personaNameFromCard } from './identity.js';
import { composePersonaPrompt, personaSceneFromKey, type PersonaScene } from './composition.js';

type PersonaPromptDependencies = {
  activePersonaFile: () => string;
  readScene: (scene: PersonaScene) => string;
  getIdentity: () => { owner: string; fallbackName: string };
  getMaxChars: () => number;
};

export const PERSONA_INJECT_MAX_CHARS_DEFAULT = 6000;

export function applyPersonaInjectLimit(value: unknown) {
  const limit = Number(value);
  if (!Number.isFinite(limit)) return PERSONA_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(limit)));
}

export function personaIdentityInputs(owner: string, nickname: string) {
  return { owner: owner.trim() || '主人', fallbackName: nickname.trim() || '这个角色' };
}

export function createPersonaPrompt({
  activePersonaFile, readScene, getIdentity, getMaxChars,
}: PersonaPromptDependencies) {
  let personaCache = { key: '', raw: '' };
  // 原始人格卡（按 mtime 缓存，不截断）。
  function personaRawContent() {
    try {
      // 角色人格系统只读取当前角色包的人格主卡。没有角色包时人格为空，
      // 不读取任何旧角色卡文件。
      const characterPersona = activePersonaFile();
      if (!characterPersona || !fs.existsSync(characterPersona)) return '';
      const stat = fs.statSync(characterPersona);
      const cacheKey = `character:${characterPersona}:${stat.mtimeMs}:${stat.size}`;
      if (personaCache.key === cacheKey) return personaCache.raw;
      const raw = fs.readFileSync(characterPersona, 'utf8');
      personaCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }

  function renderForConversation(key: string) {
    const core = personaRawContent();
    // 没有角色包时整段人格为空：连身份底座也不注入，避免凭空造出一个角色。
    if (!core.trim()) return '';
    const sceneId = personaSceneFromKey(key);
    const scene = sceneId ? readScene(sceneId) : '';
    const { owner, fallbackName } = getIdentity();
    const name = personaNameFromCard(core, fallbackName);
    const identity = buildPersonaIdentity({ name, owner });
    return composePersonaPrompt({ core, scene, identity, maxChars: getMaxChars(), sceneId });
  }

  return {
    renderForConversation,
    forPurpose: personaRawContent,
  };
}

export function isCjkLikeChar(ch: string | undefined) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  if (code === undefined) return false;
  return (
    (code >= 0x4E00 && code <= 0x9FFF) ||
    (code >= 0x3400 && code <= 0x4DBF) ||
    (code >= 0xF900 && code <= 0xFAFF) ||
    (code >= 0x3000 && code <= 0x303F)
  );
}
