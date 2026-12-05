export type ConversationKind = 'private' | 'group';

export interface ConversationRef {
  channel: 'qq';
  kind: ConversationKind;
  peerId: string;
}

export function makeConversationRef(kind: ConversationKind, peerId: string): ConversationRef {
  return {channel: 'qq', kind, peerId};
}

export function conversationKey(ref: ConversationRef): string {
  return `${ref.kind}:${ref.peerId}`;
}

export function parseConversationKey(key: string): ConversationRef | undefined {
  const match = /^(private|group):([1-9]\d*)$/.exec(key);
  if (!match) return undefined;
  return {channel: 'qq', kind: match[1] as ConversationKind, peerId: match[2]};
}
