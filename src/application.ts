import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { loadConfig, presetFor } from './config.js';
import { discoverDshBaseUrl, isLoopbackBaseUrl, probeDshBaseUrl } from './agent/discovery.js';
import { DshClient } from './agent/client.js';
import { DshAgent } from './agent/dsh-agent.js';
import { createSessionRegistry } from './agent/session-registry.js';
import { OneBotPlatform } from './platform/onebot.js';
import { acceptMessage } from './input/normalize.js';
import { OwnerInteractions } from './input/owner-interactions.js';
import { GlobalScheduler } from './scheduler/global.js';
import { OutputDispatcher } from './output/dispatcher.js';
import { GroupReplyService } from './output/replies.js';
import type { AgentPort, ChatMessage } from './core/contracts.js';

async function runChat(message: ChatMessage, agent: AgentPort, output: OutputDispatcher,
  replies: Pick<GroupReplyService, 'issue' | 'revoke'>): Promise<void> {
  const ticket = message.audience === 'group' ? replies.issue(message.conversationId) : undefined;
  let result;
  try {
    result = await agent.run(message, ticket);
  } catch {
    console.error('Agent 消息投递失败');
    await output.sendText(message.conversationId, '本次消息投递失败，请检查桥接与 DSH。');
    return;
  } finally {
    if (ticket) replies.revoke(ticket);
  }
  if (message.audience === 'owner') {
    if (result.reason === 'error') await output.sendText(message.conversationId, 'DSH 处理本轮消息时出错。');
    if (result.reason === 'completed' && result.text) await output.sendAgentText(message.conversationId, result.text);
  }
}

export async function startApplication(
  launchUrl?: string,
  reportConnection = (_service: 'dsh' | 'onebot', _connected: boolean) => {},
): Promise<void> {
  const config = await loadConfig();
  const explicitAddress = launchUrl ?? process.env.DSH_WEB_URL;
  let address = explicitAddress || config.dsh.baseUrl;
  const addressToken = address ? URL.parse(address)?.searchParams.get('token') : undefined;
  const token = launchUrl === undefined
    ? process.env.DSH_LAUNCH_TOKEN || addressToken || config.dsh.authToken
    : addressToken;
  if (!explicitAddress && (!address || (isLoopbackBaseUrl(address) && !await probeDshBaseUrl(new URL(address).origin)))) {
    address = await discoverDshBaseUrl() || address;
  }
  if (!isLoopbackBaseUrl(address)) throw new Error('请设置本机 DSH_WEB_URL');
  if (!token) throw new Error(launchUrl === undefined ? 'DSH_TOKEN_REQUIRED' : 'Amadeus 宿主启动地址缺少令牌');
  const platform = new OneBotPlatform(config.snow);
  const output = new OutputDispatcher(platform, destination => Boolean(presetFor(destination, config)));
  const replies = new GroupReplyService(config, (destination, text) => output.sendText(destination, text), token);
  const controls = new OwnerInteractions(text => output.sendText('private:' + config.owner, text));
  replies.server.listen(config.port, '127.0.0.1');
  await once(replies.server, 'listening');

  await mkdir(config.cwd, {recursive: true});
  const agent = new DshAgent(new DshClient(new URL(address).origin, token), config, await createSessionRegistry(config), controls);
  const scheduler = new GlobalScheduler(config.queueLimit, message => runChat(message, agent, output, replies));
  await agent.start(ready => {
    scheduler.setAvailable(ready);
    reportConnection('dsh', ready);
  });
  await platform.connect(input => {
    const message = acceptMessage(input, config);
    if (!message || (message.audience === 'owner' && controls.consume(message.text))) return;
    scheduler.enqueue(message);
  }, connected => reportConnection('onebot', connected)).catch(() => console.error('等待 SnowLuma 重新连接'));
}
