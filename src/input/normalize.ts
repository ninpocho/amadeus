import type { Config } from '../config.js';
import type { ChatMessage, MessagePart, PlatformMessage, ReplyTarget } from '../core/contracts.js';
import { matchesAlias } from '../group/guards.js';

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

function baseMeta(input: PlatformMessage, blockedUsers: ReadonlySet<string>) {
  const replyTo = sanitizeReplyTarget(input.replyTo, blockedUsers);
  return {
    senderId: input.senderId,
    ...(input.senderName ? {senderName: input.senderName} : {}),
    ...(input.messageId ? {messageId: input.messageId} : {}),
    ...(input.timestamp !== undefined ? {timestamp: input.timestamp} : {}),
    ...(replyTo ? {replyTo} : {}),
  };
}

function groupMetaFields(input: PlatformMessage) {
  return {
    ...(input.mentioned ? {mentioned: true} : {}),
    ...(input.mentionedIds?.length ? {mentionedIds: [...input.mentionedIds]} : {}),
    ...(input.mentionAll ? {mentionAll: true} : {}),
    ...(input.atOther ? {atOther: true} : {}),
  };
}

export type InboundPolicy = Pick<Config, 'owner' | 'ownerAllowed' | 'blockedUsers' | 'groupAllowed'>;

export type InboundClassification =
  | {kind: 'owner'; message: ChatMessage}
  | {kind: 'group'; message: ChatMessage; direct: boolean};

export interface ClassifyOptions {
  aliases?: readonly string[];
  markOwnerInGroup?: boolean;
}

function classifyOwnerMessage(
  input: PlatformMessage,
  policy: InboundPolicy,
): InboundClassification | undefined {
  if (!policy.ownerAllowed || input.senderId !== policy.owner) return undefined;
  const parts = normalizeParts(input);
  if (parts.length === 0) return undefined;
  return {
    kind: 'owner',
    message: {
      conversationId: input.conversationId,
      audience: 'owner',
      ...baseMeta(input, policy.blockedUsers),
      parts,
      text: input.text,
    },
  };
}

function classifyGroupMessage(
  input: PlatformMessage,
  policy: InboundPolicy,
  options: ClassifyOptions,
): InboundClassification | undefined {
  if (!policy.groupAllowed(input.conversation.peerId)) return undefined;
  const parts = normalizeParts(input);
  const quoteTargetIsSelf = input.replyTo?.isSelf === true;
  let groupParts = parts;
  let text = input.text;
  if (groupParts.length === 0) {
    const fallbackText = input.mentioned
      ? '（群友 @ 了你）'
      : quoteTargetIsSelf
        ? '（群友回复了你）'
        : '';
    if (!fallbackText) return undefined;
    groupParts = [{type: 'text', text: fallbackText}];
    text = fallbackText;
  }
  const senderIsOwner = Boolean(options.markOwnerInGroup) && policy.ownerAllowed && input.senderId === policy.owner;
  const direct = input.mentioned || quoteTargetIsSelf || matchesAlias(input.text, options.aliases ?? []);
  return {
    kind: 'group',
    direct,
    message: {
      conversationId: input.conversationId,
      audience: 'group',
      ...baseMeta(input, policy.blockedUsers),
      ...groupMetaFields(input),
      ...(senderIsOwner ? {senderIsOwner: true} : {}),
      parts: groupParts,
      text,
    },
  };
}

export function classifyPlatformMessage(
  input: PlatformMessage,
  policy: InboundPolicy,
  options: ClassifyOptions = {},
): InboundClassification | undefined {
  if (input.senderId === input.selfId || policy.blockedUsers.has(input.senderId)) return undefined;
  if (input.conversation.kind === 'private') {
    return classifyOwnerMessage(input, policy);
  }
  return classifyGroupMessage(input, policy, options);
}
