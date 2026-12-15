import type { AgentInteraction } from '../core/contracts.js';
import type { Interaction } from './events.js';

export function ownerRequest(frame: Interaction, respond: (value: unknown) => Promise<void>): AgentInteraction {
  const id = frame.eventId;
  if (frame.type === 'approval/requested') {
    return {id, prompt: '工具 ' + frame.toolName + ' 请求审批。' + (frame.reason ?? '') + '\n回复“通过”或“拒绝”。',
      async answer(text) {
        const normalized = text.trim();
        if (/^(通过|同意|允许|批准|yes|y|approve|ok)$/i.test(normalized)) await respond('allowed-once');
        else if (/^(拒绝|不同意|不允许|驳回|no|n|reject|deny)$/i.test(normalized)) await respond('rejected');
        else return 'invalid';
        return 'answered';
      }};
  }
  const prompt = frame.questions.map(question => [question.question, ...(question.options ?? []).map(option => option.label)].join(' ')).join('\n');
  return {id, prompt, async answer(text) {
    const note = '【回答者：主人】';
    const answers = frame.questions.map(question => {
      const hit = question.options?.find(option => option.label.trim().toLowerCase() === text.trim().toLowerCase());
      if (hit && question.multiSelect) return {id: question.id, selected: [hit.label], custom: note};
      return {id: question.id, selected: [], custom: (hit ? '选项「' + hit.label + '」' : text.trim()) + '\n' + note};
    });
    await respond({answers});
    return 'answered';
  }};
}
