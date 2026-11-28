import type { DshEnvelope } from './dsh-event-handler.js';

type StreamOperations = {
  open(): AsyncIterable<DshEnvelope>;
  transport(): string;
  handle(envelope: DshEnvelope): Promise<void>;
  reportFrameFailure(message: string, detail: string): void;
  disconnect(): void;
  log(message: string, detail?: unknown): void;
  sleep(ms: number): Promise<void>;
};

export async function runDshEventStream(ops: StreamOperations) {
  let retryMs = 3000;
  let emptyStreams = 0;
  let snapshotNoticeLogged = false;
  for (;;) {
    let received = 0;
    try {
      ops.log('连接 DSH 事件流…');
      const stream = ops.open();
      if (ops.transport() === 'snapshot' && !snapshotNoticeLogged) {
        snapshotNoticeLogged = true;
        ops.log('DSH 使用快照轮询，事件最多延迟约 1.5 秒。快照缺少的提问或审批无法送达。');
      }
      for await (const envelope of stream) {
        received++;
        try {
          await ops.handle(envelope);
        } catch (error) {
          const frame = envelope?.payload;
          const id = frame && 'sessionId' in frame ? frame.sessionId : '未知会话';
          const type = frame?.type === 'session/event' ? frame.event?.type ?? frame.type : frame?.type;
          ops.reportFrameFailure(`DSH 事件处理失败 (${id}, ${type ?? '未知帧'})`,
            error instanceof Error ? error.message : String(error));
        }
      }
      ops.log(`DSH 事件流已结束（本次收到 ${received} 帧）`);
    } catch (error) {
      ops.log('事件流中断', error instanceof Error ? error.message : String(error));
    } finally {
      ops.disconnect();
    }
    if (received) {
      emptyStreams = 0;
      retryMs = 3000;
    } else {
      emptyStreams++;
      retryMs = Math.min(30000, retryMs * 2);
      if (emptyStreams === 3) ops.log('DSH 事件流连续三次未收到帧，请检查 DSH 的版本与事件流协议。');
    }
    await ops.sleep(retryMs);
  }
}
