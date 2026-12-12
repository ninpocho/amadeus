import { z } from 'zod';
import { parseConversationKey, type ConversationRef } from '../core/conversation.js';
import { validId } from '../record.js';

export const GROUP_MASK = '你正在 QQ 群聊中，按公开场合的分寸交流。\n请勿转述与主人的私聊或其他群的非公开内容。';
export const BASE_LIMIT = 6000;
export const MASK_LIMIT = 600;

export const profileSchema = z.object({
  base: z.string().max(BASE_LIMIT),
  owner: z.string().max(MASK_LIMIT),
  groups: z.record(z.string().refine(validId), z.string().min(1).max(MASK_LIMIT)),
}).strict();

export type PersonaProfile = z.infer<typeof profileSchema>;
export const emptyProfile: PersonaProfile = {base: '', owner: '', groups: {}};

export function composePersona(profile: PersonaProfile, target: string | ConversationRef): string {
  const ref = typeof target === 'string' ? parseConversationKey(target) : target;
  const scene = ref?.kind === 'group' ? profile.groups[ref.peerId] ?? GROUP_MASK : profile.owner;
  return [
    profile.base && '【角色底座】\n' + profile.base,
    scene && '【当前场景】\n' + scene,
  ].filter(Boolean).join('\n\n');
}
