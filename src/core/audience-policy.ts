import type { AgentContentPart, AgentResult, ChatMessage } from './contracts.js';
import type { PromptRoute } from '../group/features.js';
import type { OutputDispatcher } from '../output/dispatcher.js';
import type { GroupReplyService, IssueTicketOptions } from '../output/replies.js';
import { attachHandoffContent } from '../persona/handoff.js';

export interface AudiencePolicy {
  readonly audience: ChatMessage['audience'];
  readonly persistRetry: boolean;
  issueTicket(conversationId: string, options?: IssueTicketOptions): string | undefined;
  revokeTicket(ticket: string | undefined): boolean;
  wrapPrompt(
    content: readonly AgentContentPart[],
    handoff: string,
    replyTicket?: string,
    promptRoute?: PromptRoute,
  ): AgentContentPart[];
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

function prependGroupInstruction(
  content: readonly AgentContentPart[],
  replyTicket: string,
  promptRoute?: PromptRoute,
): AgentContentPart[] {
  const prefix = promptRoute === 'proactive'
    ? '如需向群内主动发起一句话题，请调用 qq_send_message（凭据为 ' + replyTicket + '）；' +
      '直接回复普通文字群友看不见。若觉得当前不合适开口，请不要调用工具，只输出 [沉默]（保持沉默）。\n主动开场：\n'
    : '如需向群内回复，请调用 qq_send_message（凭据为 ' + replyTicket + '）；' +
      '直接回复普通文字群友看不见。若当前无需回应（例如误触、纯起哄或他人正在对话），请不要调用工具，只输出 [沉默]（保持沉默）。\n群消息：';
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
      issueTicket: (conversationId, options) => replies.issue(conversationId, options),
      revokeTicket: ticket => (ticket ? replies.revoke(ticket) : false),
      wrapPrompt: (content, handoff, replyTicket, promptRoute) => {
        const wrapped = replyTicket ? prependGroupInstruction(content, replyTicket, promptRoute) : [...content];
        return attachHandoffContent(wrapped, handoff);
      },
      deliverResult: async () => {},
    },
  };
}
