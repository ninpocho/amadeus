import { z } from 'zod';
import type { AgentContentPart } from '../core/contracts.js';
import { isRecord } from '../record.js';
import { failureReason, httpFailure, OperationError } from '../failure.js';
import { sessionSnapshot } from './events.js';
import type { DshRpcClient } from './rpc-client.js';

const presetList = z.object({presets: z.array(z.object({id: z.string()}))});
const workspace = z.object({workspace: z.object({workspaceId: z.string().min(1)})});
const session = z.object({sessionId: z.string().min(1)});
const promptResult = z.object({command: z.object({text: z.string().optional()}).nullish()}).nullish();
const historyPage = z.object({records: z.array(z.unknown())});
const queueState = z.object({queue: z.array(z.object({
  id: z.string().min(1), rpcId: z.string().optional(), placement: z.string(),
})).nullable()});
const accepted = z.object({accepted: z.literal(true)});

export class UncertainSubmission extends OperationError {}

export class DshClient {
  constructor(private readonly rpc: DshRpcClient) {}

  async confirmSession(id: string, signal?: AbortSignal): Promise<void> {
    let response = await this.rpc.request('/api/amadeus/session', {method: 'POST', signal, headers: {'x-amadeus-session': id}});
    if (response.status === 404) {
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!contentType.includes('application/json')) {
        await response.body?.cancel();
        response = await this.rpc.request('/amadeus/session', {method: 'POST', signal, headers: {'x-amadeus-session': id}});
      }
    }
    if (!response.ok) {
      if (response.status === 404) {
        const failure: unknown = await response.json().catch((cause: unknown) => {
          throw new OperationError('confirm_session', 'invalid_response', {cause});
        });
        if (isRecord(failure) && failure.code === 'session/not-found') {
          throw Object.assign(new Error('DSH 会话不存在'), {code: failure.code});
        }
      } else {
        await response.body?.cancel();
      }
      throw new OperationError('confirm_session', httpFailure(response.status));
    }
    z.object({ready: z.literal(true)}).parse(await response.json());
  }

  async createSession(cwd: string, preset: string, signal: AbortSignal): Promise<string> {
    const {presets} = presetList.parse(await this.rpc.call('agentPresets/list', {}, signal));
    if (!presets.some(item => item.id === preset)) throw new OperationError('find_session_preset', 'not_found');
    const created = workspace.parse(await this.rpc.call('workspace/create', {request: {path: cwd}}, signal));
    return session.parse(await this.rpc.call('session/create', {request: {
      workspaceId: created.workspace.workspaceId, agentPreset: preset,
    }}, signal)).sessionId;
  }

  async prompt(sessionId: string, content: AgentContentPart[], requestId: string, signal?: AbortSignal): Promise<string | undefined> {
    const request = {sessionId, requestId, mode: 'queue', content};
    const result = promptResult.safeParse(await this.rpc.call('session/prompt', {request}, signal, UncertainSubmission));
    if (!result.success) throw new UncertainSubmission('submit_prompt', 'invalid_response', {cause: result.error});
    return result.data?.command ? (result.data.command.text ?? '') : undefined;
  }

  async respond(clientId: string, eventId: string, value: unknown, signal: AbortSignal): Promise<void> {
    await this.rpc.call('$events/result', {clientId, eventId, outcome: {kind: 'result', value}}, signal);
  }

  async readSessionEvents(sessionId: string, signal: AbortSignal, maxMessages = 200) {
    const {records} = historyPage.parse(await this.rpc.call('session/events', {
      request: {address: {kind: 'session', sessionId}, maxMessages},
    }, signal));
    return sessionSnapshot(sessionId, records);
  }

  async findQueuedItem(sessionId: string, requestId: string, signal: AbortSignal): Promise<string | undefined> {
    const {queue} = queueState.parse(await this.rpc.call('session/state', {request: {sessionId}}, signal));
    const matches = queue?.filter(item => item.rpcId === requestId && item.placement === 'queued');
    if (matches?.length === 1) return matches[0].id;
  }

  async removeQueuedItem(sessionId: string, itemId: string, signal: AbortSignal): Promise<void> {
    accepted.parse(await this.rpc.call('session/updateQueue', {
      request: {sessionId, itemId, action: {kind: 'remove'}},
    }, signal));
  }
}
