import type { ConversationRef } from './conversation.js';

export type SupportedImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export interface MediaSource {
  url?: string;
  file?: string;
  fileId?: string;
  data?: Uint8Array;
  mediaType?: string;
}

export type MessagePart =
  | {type: 'text'; text: string}
  | {type: 'image'; source: MediaSource; name?: string}
  | {type: 'audio'; source: MediaSource; durationSec?: number}
  | {type: 'file'; source: MediaSource; name: string; size?: number; mime?: string}
  | {type: 'link'; url: string};

export type AgentContentPart =
  | {type: 'text'; text: string}
  | {type: 'image'; mediaType: SupportedImageMediaType; data: string; name?: string};

export interface ReplyTarget {
  messageId: string;
  senderId?: string;
  senderName?: string;
  excerpt?: string;
  isSelf?: boolean;
}

export interface PlatformMessage {
  conversation: ConversationRef;
  conversationId: string;
  senderId: string;
  senderName?: string;
  selfId: string;
  messageId?: string;
  timestamp?: number;
  mentioned: boolean;
  mentionedIds?: string[];
  mentionAll?: boolean;
  atOther?: boolean;
  replyToId?: string;
  replyTo?: ReplyTarget;
  quoteTargetIsSelf?: boolean;
  quoteTargetIsOther?: boolean;
  ttlMs?: number;
  formattedGroupContext?: boolean;
  promptRoute?: 'direct' | 'chorus' | 'question' | 'continuity' | 'interest' | 'proactive';
  proactiveHookId?: string;
  proactiveSnapshotAt?: number;
  memoryContext?: string;
  memberRoster?: string;
  batchMessageIds?: string[];
  batchPassiveSeqs?: number[];
  softWakeChargeIds?: string[];
  parts: MessagePart[];
  text: string;
}

export interface ChatMessage {
  conversation: ConversationRef;
  conversationId: string;
  audience: 'owner' | 'group';
  senderId?: string;
  senderName?: string;
  senderIsOwner?: boolean;
  messageId?: string;
  timestamp?: number;
  mentioned?: boolean;
  mentionedIds?: string[];
  mentionAll?: boolean;
  atOther?: boolean;
  replyToId?: string;
  replyTo?: ReplyTarget;
  quoteTargetIsSelf?: boolean;
  quoteTargetIsOther?: boolean;
  ttlMs?: number;
  formattedGroupContext?: boolean;
  promptRoute?: 'direct' | 'chorus' | 'question' | 'continuity' | 'interest' | 'proactive';
  proactiveHookId?: string;
  proactiveSnapshotAt?: number;
  memoryContext?: string;
  memberRoster?: string;
  batchMessageIds?: string[];
  batchPassiveSeqs?: number[];
  softWakeChargeIds?: string[];
  parts: MessagePart[];
  text: string;
}

export interface DownloadedMedia {
  bytes: Uint8Array;
  mediaType?: string;
  name?: string;
}

export interface PlatformPort {
  run(options: PlatformRun): Promise<void>;
  send(conversationId: string, text: string): Promise<SendReceipt>;
  fetchMedia?(kind: 'image' | 'audio' | 'file', source: MediaSource, signal: AbortSignal): Promise<DownloadedMedia>;
}

export type PlatformStatus =
  | {state: 'connecting' | 'connected' | 'failed' | 'stopped'}
  | {state: 'retrying'; retryInMs: number};

export interface PlatformRun {
  receive(message: PlatformMessage): void;
  report(status: PlatformStatus): void;
  signal: AbortSignal;
}

export type SendReceipt = {status: 'sent'} | {status: 'failed' | 'unknown'; error: Error};

export type AgentResult =
  | {reason: 'completed' | 'error' | 'cancelled'; text: string}
  | {reason: 'timed_out'; queue: 'removed' | 'not_submitted' | 'unknown'};

export interface AgentInteraction {
  id: string;
  prompt: string;
  answer(text: string): Promise<'answered' | 'invalid'>;
}

export interface AgentRunInput {
  conversationId: string;
  audience: 'owner' | 'group';
  promptRoute?: ChatMessage['promptRoute'];
  content: AgentContentPart[];
}

export type HarnessRecoveryState = 'idle' | 'retrying';

export interface HarnessStatus {
  connected: boolean;
  recovery: HarnessRecoveryState;
}

export interface AgentPort {
  run(input: AgentRunInput, replyTicket?: string, signal?: AbortSignal): Promise<AgentResult>;
}

export interface AgentHarness extends AgentPort {
  start(
    report: (status: HarnessStatus) => void,
    deliverRecovered: (destination: string, result: AgentResult) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void>;
}
