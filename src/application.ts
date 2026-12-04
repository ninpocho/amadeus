import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { loadConfig, presetFor } from './config.js';
import { discoverDshBaseUrl, isLoopbackBaseUrl, probeDshBaseUrl } from './agent/discovery.js';
import { DshClient } from './agent/client.js';
import { DshAgent, type DshStatus } from './agent/dsh-agent.js';
import { DshEventStream } from './agent/event-stream.js';
import { DshRpcClient } from './agent/rpc-client.js';
import { SessionBinding } from './agent/session-binding.js';
import { createSessionRegistry } from './agent/session-registry.js';
import { OneBotPlatform } from './platform/onebot.js';
import { acceptMessage } from './input/normalize.js';
import { OwnerInteractions } from './input/owner-interactions.js';
import { GlobalScheduler } from './scheduler/global.js';
import { OutputDispatcher } from './output/dispatcher.js';
import { GroupReplyService } from './output/replies.js';
import type { AgentPort, AgentResult, ChatMessage, PlatformStatus } from './core/contracts.js';
import { failureReason, OperationError } from './failure.js';
import { logFailure } from './log.js';
import { createPersonaReader } from './persona/settings.js';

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

export interface BridgeStatus {
  ready: boolean;
  dsh: DshStatus;
  oneBot: PlatformStatus;
}

export async function startApplication(
  launchUrl?: string,
  reportStatus = (_status: BridgeStatus) => {},
  shutdown?: AbortSignal,
): Promise<void> {
  shutdown?.throwIfAborted();
  const readPersona = await createPersonaReader();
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
  const lifetime = new AbortController();
  const signal = shutdown ? AbortSignal.any([shutdown, lifetime.signal]) : lifetime.signal;
  let scheduler: GlobalScheduler | undefined;
  try {
    signal.throwIfAborted();
    replies.server.listen({port: config.port, host: '127.0.0.1', signal});
    await once(replies.server, 'listening', {signal}).catch((cause: unknown) => {
      throw new OperationError('listen_group_reply', failureReason(cause), {cause});
    });

    await mkdir(config.cwd, {recursive: true}).catch((cause: unknown) => {
      throw new OperationError('create_session_directory', failureReason(cause), {cause});
    });
    const origin = new URL(address).origin;
    const rpc = new DshRpcClient(origin, token);
    const client = new DshClient(rpc);
    const events = new DshEventStream(origin, rpc);
    const binding = new SessionBinding(client, events, config, await createSessionRegistry(config),
      [token, config.dsh.authToken ?? '', config.snow.accessToken, config.snow.wsToken, config.snowStartup.webUiPassword],
      readPersona);
    const agent = new DshAgent(client, events, binding, controls);
    const queue = scheduler = new GlobalScheduler(config.queueLimit, message => runChat(message, agent, output, replies));
    let dsh: DshStatus = {connected: false, recovery: 'idle'};
    let oneBot: PlatformStatus = {state: 'connecting'};
    const publish = () => {
      const ready = !signal.aborted && dsh.connected && dsh.recovery === 'idle' && oneBot.state === 'connected';
      reportStatus({ready, dsh, oneBot});
    };
    await agent.start(status => {
      dsh = status;
      queue.setAvailable(!signal.aborted && dsh.connected && dsh.recovery === 'idle');
      publish();
    }, (destination, result) => sendOwnerResult(output, destination, result), signal);
    await platform.run({
      receive(input) {
        const message = acceptMessage(input, config);
        if (!message || (message.audience === 'owner' && controls.consume(message.text))) return;
        queue.enqueue(message);
      },
      report(status) {
        oneBot = status;
        publish();
      },
      signal,
    });
  } catch (error) {
    if (!shutdown?.aborted) throw error;
  } finally {
    lifetime.abort();
    scheduler?.setAvailable(false);
    controls.clear();
    replies.close();
  }
}
