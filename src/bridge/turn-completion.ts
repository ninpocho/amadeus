import { mdToPlain } from '../md-to-plain.js';
import type { CompletedTurn } from './turn-tracker.js';

type Operations = {
  recordPurpose(sessionId: string, turn: CompletedTurn): void;
  consumeSilentTurn(sessionId: string): boolean;
  finishWake(key: string, sessionId: string, turn: CompletedTurn): void;
  channel(key: string): 'group' | 'owner-private' | 'drop';
  shouldBlockSilentReply(key: string): boolean;
  errorForDisplay(key: string, message: string): string;
  log(message: string): void;
  appendActivity(message: string): void;
  sendToQQ(key: string, text: string, options?: { remember: boolean }): Promise<unknown>;
};

export function createTurnCompletion(ops: Operations) {
  return async function completeTurn(key: string, sessionId: string, turn: CompletedTurn) {
    try {
      ops.recordPurpose(sessionId, turn);
    } catch (error) {
      ops.log(`[目的] 回合回执异常：${error instanceof Error ? error.message : String(error)}`);
    }
    if (ops.consumeSilentTurn(sessionId)) {
      ops.log(`摘要投喂 turn 结束，静默 (${key})`);
      return;
    }
    ops.finishWake(key, sessionId, turn);
    const channel = ops.channel(key);
    if (turn.reason.kind === 'error') {
      const message = ops.errorForDisplay(key, turn.reason.error?.message ?? '未知错误');
      ops.log(`⚠️ agent 处理出错 (${key})：${message}`);
      ops.appendActivity(`${key} agent 处理出错：${message.slice(0, 80)}`);
      if (channel === 'owner-private') await ops.sendToQQ(key, `⚠️ agent 处理出错：${message}`);
      return;
    }
    if (turn.reason.kind === 'aborted') {
      ops.log(`⏹️ 回合被中止 (${key})`);
      if (channel !== 'drop') await ops.sendToQQ(key, '⏹️ 已停止');
      return;
    }
    if (!turn.text.trim()) {
      ops.log(`回合完成但无文本 (${key})`);
      return;
    }
    if (turn.reason.kind !== 'completed') return;
    const plain = mdToPlain(turn.text);
    if (!plain.trim()) {
      ops.log(`agent 回复为空（仅格式/空白）(${key})`);
    } else if (plain.trim().toUpperCase() === '[SILENT]') {
      ops.log(`社交模式：AI 选择静默（[SILENT]）(${key})`);
    } else if (turn.sendToolSucceeded) {
      ops.log(`工具已发送消息，跳过自动转发 (${key})`);
    } else if (channel === 'group') {
      const preview = plain.slice(0, 80);
      ops.log(`[群聊] AI 内部输出（不自动转发）(${key}): ${preview}`);
      ops.appendActivity(`${key} [群聊] AI 内部输出：${preview}${plain.length > 80 ? '…' : ''}`);
    } else if (channel === 'owner-private') {
      if (ops.shouldBlockSilentReply(key)) {
        ops.log(`静默模式，拦截在途回复 (${key})`);
        ops.appendActivity(`${key} 静默模式，拦截在途回复`);
        return;
      }
      ops.log(`agent 回复 (${key}) ${plain.length} 字`);
      await ops.sendToQQ(key, plain, { remember: true });
    }
  };
}
