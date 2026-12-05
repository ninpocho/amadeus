import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig } from './config.js';
import { logFailure } from './log.js';
import { createGroupReplyHandler } from './mcp-reply-tool.js';

const config = await loadConfig().catch((error: unknown) => {
  logFailure('error', 'mcp_start_failed', 'load_config', error);
  process.exit(1);
});
const server = new McpServer({ name: 'amadeus', version: '0.1.0' });
server.tool('qq_send_message', '向本次点名所在的群回复一条文本。',
  { ticket: z.string().regex(/^ama_[0-9a-f]{48}$/), text: z.string().trim().min(1).max(500) },
  createGroupReplyHandler(config.port));
await server.connect(new StdioServerTransport());
