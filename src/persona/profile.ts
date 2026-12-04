import { z } from 'zod';
import { validId } from '../record.js';

export const GROUP_MASK = '你正在 QQ 群聊中，按公开场合的分寸交流。\n请勿转述与主人的私聊或其他群的非公开内容。';
export const BASE_LIMIT = 6000;
export const MASK_LIMIT = 600;
const maskId = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const mask = z.object({id: maskId, name: z.string().trim().min(1).max(48), text: z.string().trim().min(1).max(MASK_LIMIT)}).strict();
const group = z.object({groupId: z.string().refine(validId), maskId}).strict();

export const profileSchema = z.object({
  base: z.string().trim().max(BASE_LIMIT),
  masks: z.array(mask).max(32),
  ownerMask: maskId.nullable(),
  groups: z.array(group).max(256),
}).strict().refine(profile => {
  const ids = new Set(profile.masks.map(item => item.id));
  return ids.size === profile.masks.length &&
    (profile.ownerMask === null || ids.has(profile.ownerMask)) &&
    new Set(profile.groups.map(item => item.groupId)).size === profile.groups.length &&
    profile.groups.every(item => ids.has(item.maskId));
});

export type PersonaProfile = z.infer<typeof profileSchema>;
export const emptyProfile: PersonaProfile = {base: '', masks: [], ownerMask: null, groups: []};

export function composePersona(profile: PersonaProfile, conversationId: string): string {
  const isGroup = conversationId.startsWith('group:');
  const selection = isGroup
    ? profile.groups.find(item => item.groupId === conversationId.slice('group:'.length))?.maskId
    : profile.ownerMask;
  const scene = profile.masks.find(item => item.id === selection)?.text ?? (isGroup ? GROUP_MASK : '');
  return [
    profile.base && '【角色底座】\n' + profile.base,
    scene && '【当前场景】\n' + scene,
  ].filter(Boolean).join('\n\n');
}
