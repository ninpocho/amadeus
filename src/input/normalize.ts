import type { Config } from '../config.js';
import type { ChatMessage, MessagePart, PlatformMessage, ReplyTarget } from '../core/contracts.js';

function normalizeParts(input: PlatformMessage): MessagePart[] {
  if (input.parts.length > 0) return input.parts;
  return input.text ? [{type: 'text', text: input.text}] : [];
}

function sanitizeReplyTarget(replyTo: ReplyTarget | undefined, blockedUsers: ReadonlySet<string>): ReplyTarget | undefined {
  if (!replyTo) return undefined;
  if (replyTo.senderId && blockedUsers.has(replyTo.senderId)) {
    return {
      messageId: replyTo.messageId,
      ...(replyTo.isSelf !== undefined ? {isSelf: replyTo.isSelf} : {}),
    };
  }
  return replyTo;
}

function commonMeta(input: PlatformMessage, blockedUsers: ReadonlySet<string>) {
  const replyTo = sanitizeReplyTarget(input.replyTo, blockedUsers);
  return {
    senderId: input.senderId,
    ...(input.senderName ? {senderName: input.senderName} : {}),
    ...(input.messageId ? {messageId: input.messageId} : {}),
    ...(input.timestamp !== undefined ? {timestamp: input.timestamp} : {}),
    ...(input.mentioned ? {mentioned: true} : {}),
    ...(input.mentionedIds?.length ? {mentionedIds: [...input.mentionedIds]} : {}),
    ...(input.mentionAll ? {mentionAll: true} : {}),
    ...(input.atOther ? {atOther: true} : {}),
    ...(input.replyToId ? {replyToId: input.replyToId} : {}),
    ...(replyTo ? {replyTo} : {}),
    ...(input.quoteTargetIsSelf !== undefined ? {quoteTargetIsSelf: input.quoteTargetIsSelf} : {}),
    ...(input.quoteTargetIsOther !== undefined ? {quoteTargetIsOther: input.quoteTargetIsOther} : {}),
  };
}

export function acceptMessage(
  input: PlatformMessage,
  policy: Pick<Config, 'owner' | 'ownerAllowed' | 'blockedUsers' | 'groupAllowed'>,
): ChatMessage | undefined {
  if (input.senderId === input.selfId || policy.blockedUsers.has(input.senderId)) return;
  const parts = normalizeParts(input);
  const meta = commonMeta(input, policy.blockedUsers);
  if (input.conversation.kind === 'private') {
    if (!policy.ownerAllowed || input.senderId !== policy.owner || parts.length === 0) return;
    return {
      conversation: input.conversation,
      conversationId: input.conversationId,
      audience: 'owner',
      ...meta,
      parts,
      text: input.text,
    };
  }
  const woken = input.mentioned || input.quoteTargetIsSelf === true;
  if (!woken || !policy.groupAllowed(input.conversation.peerId)) return;
  const fallbackText = input.mentioned ? '（群友 @ 了你）' : '（群友回复了你）';
  const groupParts = parts.length > 0 ? parts : [{type: 'text', text: fallbackText} satisfies MessagePart];
  return {
    conversation: input.conversation,
    conversationId: input.conversationId,
    audience: 'group',
    ...meta,
    parts: groupParts,
    text: input.text || fallbackText,
  };
}
