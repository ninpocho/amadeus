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

export interface PlatformMessage {
  conversation: ConversationRef;
  conversationId: string;
  senderId: string;
  selfId: string;
  mentioned: boolean;
  parts: MessagePart[];
  text: string;
}

export interface ChatMessage {
  conversation: ConversationRef;
  conversationId: string;
  audience: 'owner' | 'group';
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
  content: AgentContentPart[];
}

export interface AgentPort {
  run(input: AgentRunInput, replyTicket?: string): Promise<AgentResult>;
}
