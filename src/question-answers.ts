import type { Question } from './dsh-events.js';

export function buildQuestionAnswers(questions: Question[], answer: string) {
  const text = answer.trim();
  const note = '【回答者：主人】';
  return questions.map(question => {
    const hit = question.options?.find(option => option.label.trim().toLowerCase() === text.toLowerCase());
    if (hit && question.multiSelect) return {id: question.id, selected: [hit.label], custom: note};
    const reply = hit ? '选项「' + hit.label + '」' : text;
    return {id: question.id, selected: [], custom: reply + '\n' + note};
  });
}
