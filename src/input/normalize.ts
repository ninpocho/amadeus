import type { Config } from '../config.js';
import type { ChatMessage, PlatformMessage } from '../core/contracts.js';

export function acceptMessage(input: PlatformMessage, policy: Pick<Config, 'owner' | 'ownerAllowed' | 'blockedUsers' | 'groupAllowed'>): ChatMessage | undefined {
  if (input.senderId === input.selfId || policy.blockedUsers.has(input.senderId)) return;
  if (input.kind === 'private') {
    if (!policy.ownerAllowed || input.senderId !== policy.owner || !input.text) return;
    return {conversationId: input.conversationId, audience: 'owner', text: input.text};
  }
  if (!input.mentioned || !policy.groupAllowed(input.conversationId.slice('group:'.length))) return;
  return {conversationId: input.conversationId, audience: 'group', text: input.text || '（群友 @ 了你）'};
}
