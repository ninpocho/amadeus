import { isRecord } from './record.js';
import { logFailure } from './log.js';

export function createGroupReplyHandler(port: number, fetchImpl: typeof fetch = fetch) {
  return async ({ ticket, text }: { ticket: string; text: string }) => {
    try {
      const res = await fetchImpl('http://127.0.0.1:' + port + '/reply', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { 'content-type': 'application/json', 'x-amadeus-ticket': ticket },
        body: JSON.stringify({ text }),
      });
      const result: unknown = await res.json();
      if (!isRecord(result) || typeof result.message !== 'string') throw new Error('无效发送回执');
      return { isError: !res.ok, content: [{ type: 'text' as const, text: result.message }] };
    } catch (error) {
      logFailure('warn', 'mcp_reply_failed', 'request_group_reply', error);
      return { isError: true, content: [{ type: 'text' as const, text: '桥接不可用或发送回执未知' }] };
    }
  };
}
