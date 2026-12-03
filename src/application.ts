import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { loadConfig, presetFor } from './config.js';
import { discoverDshBaseUrl, isLoopbackBaseUrl, probeDshBaseUrl } from './agent/discovery.js';
import { DshClient } from './agent/client.js';
import { DshAgent, type RecoveryState } from './agent/dsh-agent.js';
import { DshEventStream, type DshTransport } from './agent/event-stream.js';
import { DshRpcClient } from './agent/rpc-client.js';
import { SessionBinding } from './agent/session-binding.js';
import { createSessionRegistry } from './agent/session-registry.js';
import { OneBotPlatform } from './platform/onebot.js';
import { acceptMessage } from './input/normalize.js';
import { OwnerInteractions } from './input/owner-interactions.js';
import { GlobalScheduler } from './scheduler/global.js';
import { OutputDispatcher } from './output/dispatcher.js';
import { GroupReplyService } from './output/replies.js';
import type { AgentPort, AgentResult, ChatMessage } from './core/contracts.js';
import { failureReason, OperationError } from './failure.js';
import { logFailure } from './log.js';

async function runChat(message: ChatMessage, agent: AgentPort, output: OutputDispatcher,
  replies: Pick<GroupReplyService, 'issue' | 'revoke'>): Promise<void> {
  const ticket = message.audience === 'group' ? replies.issue(message.conversationId) : undefined;
  let result;
  try {
    result = await agent.run(message, ticket);
  } catch (error) {
    logFailure('error', 'agent_delivery_failed', 'run_turn', error);
    await output.sendText(message.conversationId, '本次消息投递失败，请检查桥接与 DSH。');
    return;
  } finally {
    if (ticket) replies.revoke(ticket);
  }
  if (message.audience === 'owner') {
    await sendOwnerResult(output, message.conversationId, result);
  }
}

async function sendOwnerResult(output: OutputDispatcher, destination: string, result: AgentResult): Promise<void> {
  if (result.reason === 'timed_out') {
    const text = result.queue === 'removed' ? '本轮等待超时，已从 DSH 队列移除。'
      : result.queue === 'not_submitted' ? '本轮在提交给 DSH 前已超时。' : '本轮等待超时，尚未收到 DSH 完成确认。';
    await output.sendText(destination, text);
  }
  if (result.reason === 'error') await output.sendText(destination, 'DSH 处理本轮消息时出错。');
  if (result.reason === 'completed' && result.text) await output.sendAgentText(destination, result.text);
}

export async function startApplication(
  launchUrl?: string,
  reportConnection = (_service: 'dsh' | 'onebot', _connected: boolean, _recovery?: RecoveryState, _transport?: DshTransport) => {},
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
  if (!isLoopbackBaseUrl(address)) throw new OperationError('configure_dsh_address', 'invalid_config');
  if (!token) throw new OperationError('read_dsh_launch_token', 'not_found');
  const platform = new OneBotPlatform(config.snow);
  const output = new OutputDispatcher(platform, destination => Boolean(presetFor(destination, config)));
  const replies = new GroupReplyService(config, (destination, text) => output.sendText(destination, text), token);
  const controls = new OwnerInteractions(text => output.sendText('private:' + config.owner, text));
  replies.server.listen(config.port, '127.0.0.1');
  await once(replies.server, 'listening').catch((cause: unknown) => {
    throw new OperationError('listen_group_reply', failureReason(cause), {cause});
  });

  await mkdir(config.cwd, {recursive: true}).catch((cause: unknown) => {
    throw new OperationError('create_session_directory', failureReason(cause), {cause});
  });
  const origin = new URL(address).origin;
  const rpc = new DshRpcClient(origin, token);
  const client = new DshClient(rpc);
  const events = new DshEventStream(origin, rpc);
  const binding = new SessionBinding(client, events, config, await createSessionRegistry(config));
  const agent = new DshAgent(client, events, binding, controls);
  const scheduler = new GlobalScheduler(config.queueLimit, message => runChat(message, agent, output, replies));
  await agent.start(({connected, recovery, transport}) => {
    scheduler.setAvailable(connected && recovery === 'idle');
    reportConnection('dsh', connected, recovery, transport);
  }, (destination, result) => sendOwnerResult(output, destination, result));
  await platform.connect(input => {
    const message = acceptMessage(input, config);
    if (!message || (message.audience === 'owner' && controls.consume(message.text))) return;
    scheduler.enqueue(message);
  }, connected => reportConnection('onebot', connected));
}
