import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { isRecord } from './record.js';
import { loadConfig } from './config.js';
import { logFailure } from './log.js';

const config = await loadConfig().catch((error: unknown) => {
  logFailure('error', 'mcp_start_failed', 'load_config', error);
  process.exit(1);
});
const server = new McpServer({ name: 'amadeus', version: '0.1.0' });
server.tool('qq_send_message', '向本次点名所在的群回复一条文本。',
  { ticket: z.string().regex(/^ama_[0-9a-f]{48}$/), text: z.string().trim().min(1).max(500) },
  async ({ ticket, text }) => {
    try {
      const res = await fetch('http://127.0.0.1:' + config.port + '/reply', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { 'content-type':'application/json', 'x-amadeus-ticket':ticket }, body: JSON.stringify({ text }),
      });
      const result: unknown = await res.json();
      if (!isRecord(result) || typeof result.message !== 'string') throw new Error('无效发送回执');
      return { isError: !res.ok, content: [{ type:'text', text:result.message }] };
    } catch (error) {
      logFailure('warn', 'mcp_reply_failed', 'request_group_reply', error);
      return { isError:true, content:[{type:'text', text:'桥接不可用或发送回执未知'}] };
    }
  });
await server.connect(new StdioServerTransport());
