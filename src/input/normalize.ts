import type { Config } from '../config.js';
import type { ChatMessage, MessagePart, PlatformMessage } from '../core/contracts.js';

function normalizeParts(input: PlatformMessage): MessagePart[] {
  if (input.parts.length > 0) return input.parts;
  return input.text ? [{type: 'text', text: input.text}] : [];
}

export function acceptMessage(
  input: PlatformMessage,
  policy: Pick<Config, 'owner' | 'ownerAllowed' | 'blockedUsers' | 'groupAllowed'>,
): ChatMessage | undefined {
  if (input.senderId === input.selfId || policy.blockedUsers.has(input.senderId)) return;
  const parts = normalizeParts(input);
  if (input.conversation.kind === 'private') {
    if (!policy.ownerAllowed || input.senderId !== policy.owner || parts.length === 0) return;
    return {
      conversation: input.conversation,
      conversationId: input.conversationId,
      audience: 'owner',
      parts,
      text: input.text,
    };
  }
  if (!input.mentioned || !policy.groupAllowed(input.conversation.peerId)) return;
  const groupParts = parts.length > 0 ? parts : [{type: 'text', text: '（群友 @ 了你）'} satisfies MessagePart];
  return {
    conversation: input.conversation,
    conversationId: input.conversationId,
    audience: 'group',
    parts: groupParts,
    text: input.text || '（群友 @ 了你）',
  };
}
