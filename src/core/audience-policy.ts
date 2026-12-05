import type { AgentContentPart, AgentResult, ChatMessage } from './contracts.js';
import type { OutputDispatcher } from '../output/dispatcher.js';
import type { GroupReplyService } from '../output/replies.js';
import { attachHandoffContent } from '../persona/handoff.js';

export interface AudiencePolicy {
  readonly audience: ChatMessage['audience'];
  readonly persistRetry: boolean;
  issueTicket(conversationId: string): string | undefined;
  revokeTicket(ticket: string | undefined): boolean;
  wrapPrompt(content: readonly AgentContentPart[], handoff: string, replyTicket?: string): AgentContentPart[];
  deliverResult(output: OutputDispatcher, destination: string, result: AgentResult): Promise<void>;
}

export async function sendOwnerResult(output: OutputDispatcher, destination: string, result: AgentResult): Promise<void> {
  if (result.reason === 'timed_out') {
    const text = result.queue === 'removed' ? '本轮等待超时，已从 DSH 队列移除。'
      : result.queue === 'not_submitted' ? '本轮在提交给 DSH 前已超时。' : '本轮等待超时，尚未收到 DSH 完成确认。';
    await output.sendText(destination, text);
  }
  if (result.reason === 'error') await output.sendText(destination, 'DSH 处理本轮消息时出错。');
  if (result.reason === 'completed' && result.text) await output.sendAgentText(destination, result.text);
}

function prependGroupInstruction(content: readonly AgentContentPart[], replyTicket: string): AgentContentPart[] {
  const prefix =
    '如需向群内回复，请调用 qq_send_message（凭据为 ' + replyTicket + '）；' +
    '若当前无需回应（例如误触、纯起哄或他人正在对话），请不要调用工具（保持沉默）。\n群消息：';
  const firstTextIndex = content.findIndex((block): block is Extract<AgentContentPart, {type: 'text'}> => block.type === 'text');
  if (firstTextIndex >= 0) {
    const first = content[firstTextIndex] as Extract<AgentContentPart, {type: 'text'}>;
    return content.map((block, index) => (index === firstTextIndex ? {type: 'text', text: prefix + first.text} : block));
  }
  return [{type: 'text', text: prefix + '（发送了非文本内容）'}, ...content];
}

export function createAudiencePolicies(
  replies: Pick<GroupReplyService, 'issue' | 'revoke'>,
): Record<ChatMessage['audience'], AudiencePolicy> {
  return {
    owner: {
      audience: 'owner',
      persistRetry: true,
      issueTicket: () => undefined,
      revokeTicket: () => false,
      wrapPrompt: (content, handoff) => attachHandoffContent(content, handoff),
      deliverResult: sendOwnerResult,
    },
    group: {
      audience: 'group',
      persistRetry: false,
      issueTicket: conversationId => replies.issue(conversationId),
      revokeTicket: ticket => (ticket ? replies.revoke(ticket) : false),
      wrapPrompt: (content, handoff, replyTicket) => {
        const wrapped = replyTicket ? prependGroupInstruction(content, replyTicket) : [...content];
        return attachHandoffContent(wrapped, handoff);
      },
      deliverResult: async () => {},
    },
  };
}
