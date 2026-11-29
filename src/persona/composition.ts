import { selectRoleText, type RoleInjectMode } from './card.js';

export const PERSONA_SCENE_LABELS = Object.freeze({
  'qq-group': 'QQ 群聊',
  'qq-private': 'QQ 私聊',
});

export type PersonaScene = keyof typeof PERSONA_SCENE_LABELS;

type PersonaPromptParts = {
  core?: string;
  scene?: string;
  identity?: string;
  mode?: RoleInjectMode;
  maxChars?: number;
  sceneId?: PersonaScene | '';
};

/** 根据 QQ 会话 key 选择场景卡。 */
export function personaSceneFromKey(key = ''): PersonaScene | '' {
  const k = String(key ?? '');
  if (k.startsWith('group:')) return 'qq-group';
  if (k.startsWith('private:')) return 'qq-private';
  return '';
}

/** 按字符预算依次加入身份、主卡和会话场景。 */
export function composePersonaPrompt({
  core = '', scene = '', identity = '', mode = 'v2', maxChars = 6000, sceneId = '',
}: PersonaPromptParts = {}) {
  const budget = Math.max(0, Math.round(Number(maxChars) || 0));
  const sceneLabel = sceneId ? PERSONA_SCENE_LABELS[sceneId] : '';
  const sections = [
    ['身份底座', String(identity ?? '').trim()],
    ['人格主卡', selectRoleText(core, mode)],
    [sceneLabel ? `场景人格｜${sceneLabel}` : '场景人格', selectRoleText(scene, mode)],
  ].filter(([, text]) => text);

  let remaining = budget > 0 ? budget : Number.POSITIVE_INFINITY;
  const parts: string[] = [];
  for (const [label, text] of sections) {
    // 多段内容时附标题，预算包含段间空行。
    const header = sections.length > 1 ? `【${label}】\n` : '';
    const separatorLength = parts.length ? 2 : 0;
    const allowed = remaining - header.length - separatorLength;
    if (allowed <= 0) continue;
    const content = text.slice(0, allowed).trimEnd();
    if (!content) continue;
    parts.push(header + content);
    remaining -= header.length + content.length + separatorLength;
  }

  return parts.join('\n\n');
}
