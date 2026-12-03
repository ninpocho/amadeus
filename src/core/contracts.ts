export interface PlatformMessage {
  kind: 'private' | 'group';
  conversationId: string;
  senderId: string;
  selfId: string;
  mentioned: boolean;
  text: string;
}

export interface ChatMessage {
  conversationId: string;
  audience: 'owner' | 'group';
  text: string;
}

export interface PlatformPort {
  run(options: PlatformRun): Promise<void>;
  send(conversationId: string, text: string): Promise<SendReceipt>;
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

export interface AgentPort {
  run(message: ChatMessage, replyTicket?: string): Promise<AgentResult>;
}
