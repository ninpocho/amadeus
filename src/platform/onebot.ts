import { readFile, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../config.js';
import { validId } from '../config.js';
import type {
  DownloadedMedia,
  MediaSource,
  MessagePart,
  PlatformMessage,
  PlatformPort,
  PlatformRun,
  SendReceipt,
} from '../core/contracts.js';
import { conversationKey, makeConversationRef, parseConversationKey } from '../core/conversation.js';
import { isPublicHttpUrl } from '../media/link-guard.js';
import { isRecord } from '../record.js';
import { requireOneBotAccount } from './onebot-account.js';
import { failureReason, httpFailure, OperationError, type FailureReason } from '../failure.js';
import { logEvent } from '../log.js';

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
const MEDIA_FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_BYTES = 20 * 1024 * 1024;
const MAX_MEDIA_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const URL_IN_TEXT = /https?:\/\/[^\s<>'"\]]+/giu;

function unescapeCq(value: string): string {
  return value.replace(/&amp;|&#91;|&#93;|&#44;/gu, entity =>
    entity === '&amp;' ? '&' : entity === '&#91;' ? '[' : entity === '&#93;' ? ']' : ',');
}

function parseCqParams(raw: string | undefined): Record<string, string> {
  const params: Record<string, string> = {};
  if (!raw) return params;
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    params[pair.slice(0, eq).trim()] = unescapeCq(pair.slice(eq + 1));
  }
  return params;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractLinks(text: string, seen: Set<string>, parts: MessagePart[]): void {
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const cleaned = match[0].replace(/[.,;:!?)'"\]`。，；：]+$/u, '');
    if (!cleaned || seen.has(cleaned)) continue;
    if (!URL.parse(cleaned)) continue;
    seen.add(cleaned);
    parts.push({type: 'link', url: cleaned});
  }
}

function pushTextSegment(raw: string, textChunks: string[], seenLinks: Set<string>, parts: MessagePart[]): void {
  const unescaped = unescapeCq(raw);
  if (!unescaped.trim()) return;
  const trimmed = unescaped.trim();
  textChunks.push(trimmed);
  parts.push({type: 'text', text: trimmed});
  extractLinks(trimmed, seenLinks, parts);
}

export function decodeMessage(event: unknown): PlatformMessage | undefined {
  if (!isRecord(event) || event.post_type !== 'message') return;
  const kind = event.message_type;
  if (kind !== 'group' && kind !== 'private') return;
  const target = kind === 'group' ? event.group_id : event.user_id;
  if (![target, event.user_id, event.self_id].every(validId)) return;
  const selfId = String(event.self_id);
  const conversation = makeConversationRef(kind, String(target));
  const conversationId = conversationKey(conversation);
  const content: unknown = event.message;
  const parts: MessagePart[] = [];
  const textChunks: string[] = [];
  const seenLinks = new Set<string>();
  let mentioned = false;

  if (typeof content === 'string') {
    const cqPattern = /\[CQ:([a-zA-Z0-9_-]+)(?:,([^\]]*))?\]/gu;
    let cursor = 0;
    for (const match of content.matchAll(cqPattern)) {
      if (match.index > cursor) {
        pushTextSegment(content.slice(cursor, match.index), textChunks, seenLinks, parts);
      }
      cursor = match.index + match[0].length;
      const type = match[1];
      const params = parseCqParams(match[2]);
      if (type === 'at' && params.qq === selfId) mentioned = true;
      else if (type === 'image') {
        parts.push({type: 'image', source: {file: params.file, url: params.url}, name: params.file});
      } else if (type === 'record') {
        parts.push({type: 'audio', source: {file: params.file, url: params.url}});
      } else if (type === 'file') {
        parts.push({
          type: 'file',
          source: {file: params.file, url: params.url, fileId: params.file_id},
          name: params.name || params.file || 'file',
          size: asNumber(params.size),
        });
      }
    }
    if (cursor < content.length) {
      pushTextSegment(content.slice(cursor), textChunks, seenLinks, parts);
    }
  } else if (Array.isArray(content)) {
    for (const part of content as unknown[]) {
      if (!isRecord(part) || !isRecord(part.data)) continue;
      if (part.type === 'text' && typeof part.data.text === 'string') {
        pushTextSegment(part.data.text, textChunks, seenLinks, parts);
      } else if (part.type === 'at' && String(part.data.qq) === selfId) {
        mentioned = true;
      } else if (part.type === 'image') {
        const file = asString(part.data.file);
        const url = asString(part.data.url);
        parts.push({type: 'image', source: {file, url}, name: file});
      } else if (part.type === 'record') {
        const file = asString(part.data.file);
        const url = asString(part.data.url);
        parts.push({type: 'audio', source: {file, url}});
      } else if (part.type === 'file') {
        const file = asString(part.data.file);
        const url = asString(part.data.url);
        const fileId = asString(part.data.file_id);
        const name = asString(part.data.name) || file || 'file';
        parts.push({type: 'file', source: {file, url, fileId}, name, size: asNumber(part.data.size)});
      }
    }
  }
  return {
    conversation,
    conversationId,
    senderId: String(event.user_id),
    selfId,
    mentioned,
    parts,
    text: textChunks.join(' ').trim(),
  };
}

export class OneBotPlatform implements PlatformPort {
  private running = false;

  constructor(
    private readonly gateway: Config['snow'],
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async run(options: PlatformRun): Promise<void> {
    const {report, signal} = options;
    if (this.running) throw new OperationError('run_onebot_events', 'invalid_state');
    this.running = true;
    try {
      if (!signal.aborted) {
        report({state: 'connecting'});
        await this.followEvents(this.eventAddress(), options);
      }
    } catch (error) {
      report({state: 'failed'});
      throw error;
    } finally {
      this.running = false;
    }
    report({state: 'stopped'});
  }

  private eventAddress(): URL {
    const endpoint = URL.parse(this.gateway.wsUrl);
    if (!endpoint || !['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.href.includes('#') ||
        endpoint.username || endpoint.password) {
      throw new OperationError('configure_onebot_address', 'invalid_config');
    }
    if (this.gateway.wsToken && !endpoint.searchParams.has('access_token')) {
      endpoint.searchParams.set('access_token', this.gateway.wsToken);
    }

    return endpoint;
  }

  private async followEvents(endpoint: URL, options: PlatformRun): Promise<void> {
    const {report, signal} = options;
    let reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    let lastFailure: FailureReason | undefined;
    while (!signal.aborted) {
      const reason = await this.followConnection(endpoint, options, () => {
        reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
        if (lastFailure) logEvent('info', 'onebot_reconnected', 'read_onebot_events');
        lastFailure = undefined;
        report({state: 'connected'});
      });
      if (signal.aborted || !reason) return;
      if (reason !== lastFailure) logEvent('warn', 'onebot_disconnected', 'read_onebot_events', reason);
      lastFailure = reason;
      report({state: 'retrying', retryInMs: reconnectDelay});
      await sleep(reconnectDelay, undefined, {signal}).catch(error => {
        if (!signal.aborted) throw error;
      });
      reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  private followConnection(endpoint: URL, {signal, receive}: PlatformRun,
    onOpen: () => void): Promise<FailureReason | undefined> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(endpoint);
      socket.binaryType = 'arraybuffer';
      let ended = false;
      const finish = (result: {reason?: FailureReason} | {error: unknown}) => {
        if (ended) return;
        ended = true;
        clearTimeout(deadline);
        signal.removeEventListener('abort', aborted);
        socket.removeEventListener('open', opened);
        socket.removeEventListener('message', receiveFrame);
        try {
          if (socket.readyState < WebSocket.CLOSING) socket.close();
        } catch (error) {
          reject('error' in result ? result.error : error);
          return;
        } finally {
          socket.removeEventListener('close', disconnected);
          socket.removeEventListener('error', disconnected);
        }
        if ('error' in result) reject(result.error);
        else resolve(result.reason);
      };
      const receiveFrame = (event: MessageEvent<unknown>) => {
        const data = event.data instanceof ArrayBuffer ? Buffer.from(event.data).toString('utf8') : event.data;
        if (typeof data !== 'string') return;
        let body: unknown;
        try { body = JSON.parse(data); }
        catch { return; }
        try {
          const message = decodeMessage(body);
          if (message && (!this.gateway.bot || message.selfId === this.gateway.bot)) receive(message);
        } catch (error) {
          finish({error});
        }
      };
      const opened = () => {
        clearTimeout(deadline);
        try { onOpen(); }
        catch (error) { finish({error}); }
      };
      const disconnected = (event: Event) => finish({
        reason: failureReason('error' in event ? event.error : undefined, 'connection_lost'),
      });
      const aborted = () => finish({});
      const deadline = setTimeout(() => finish({reason: 'timeout'}), CONNECT_TIMEOUT_MS);
      socket.addEventListener('open', opened, {once: true});
      socket.addEventListener('message', receiveFrame);
      socket.addEventListener('close', disconnected, {once: true});
      socket.addEventListener('error', disconnected, {once: true});
      signal.addEventListener('abort', aborted, {once: true});
      if (signal.aborted) aborted();
    });
  }

  async send(conversationId: string, text: string): Promise<SendReceipt> {
    const ref = parseConversationKey(conversationId);
    if (!ref || !validId(ref.peerId)) throw new Error('平台会话标识无效');
    const id = Number(ref.peerId);
    const action = ref.kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const destination = ref.kind === 'private' ? {user_id: id} : {group_id: id};
    if (this.gateway.bot) {
      try {
        if (await requireOneBotAccount(this.gateway, undefined, this.fetchImpl) !== this.gateway.bot) {
          return {status: 'failed', error: new OperationError('verify_onebot_account', 'permission_denied')};
        }
      } catch (cause) {
        return {status: 'failed', error: new OperationError('verify_onebot_account', failureReason(cause), {cause})};
      }
    }
    try {
      const response = await this.fetchImpl(this.gateway.httpUrl.replace(/\/+$/, '') + '/' + action, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {'content-type': 'application/json', ...(this.gateway.accessToken ? {authorization: 'Bearer ' + this.gateway.accessToken} : {})},
        body: JSON.stringify({...destination, message: [{type: 'text', data: {text: text.replace(/\[CQ:/gi, '[CQ：')}}]}),
      });
      if (!response.ok) {
        const reason = httpFailure(response.status);
        await response.body?.cancel();
        return {status: 'unknown', error: new OperationError('send_onebot_text', reason)};
      }
      const body: unknown = await response.json();
      if (isRecord(body) && body.status === 'ok' && body.retcode === 0) return {status: 'sent'};
      const failed = isRecord(body) && body.status === 'failed';
      const reason = failed ? 'request_rejected' : 'invalid_response';
      return {status: failed ? 'failed' : 'unknown', error: new OperationError('send_onebot_text', reason)};
    } catch (cause) {
      const error = new OperationError('send_onebot_text', failureReason(cause, 'network_error'), {cause});
      return {status: 'unknown', error};
    }
  }

  async fetchMedia(kind: 'image' | 'audio' | 'file', source: MediaSource, signal: AbortSignal): Promise<DownloadedMedia> {
    if (source.data) return {bytes: source.data, mediaType: source.mediaType};
    let resolvedUrl = source.url;
    let localFile: string | undefined;

    if (!resolvedUrl && source.file && (kind === 'image' || kind === 'audio')) {
      const endpoint = kind === 'image' ? 'get_image' : 'get_record';
      const resolved = await this.callOneBotApi(endpoint, {file: source.file}, signal);
      if (isRecord(resolved)) {
        resolvedUrl = asString(resolved.url);
        localFile = asString(resolved.file);
      }
    }

    if (resolvedUrl) {
      return this.downloadMediaUrl(resolvedUrl, signal);
    }
    if (localFile) {
      const info = await stat(localFile);
      if (info.size > MAX_FETCH_BYTES) throw new OperationError('read_onebot_media', 'request_rejected');
      return {bytes: new Uint8Array(await readFile(localFile))};
    }
    throw new OperationError('fetch_onebot_media', 'not_found');
  }

  private async callOneBotApi(action: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const response = await this.fetchImpl(this.gateway.httpUrl.replace(/\/+$/, '') + '/' + action, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS)]),
      headers: {
        'content-type': 'application/json',
        ...(this.gateway.accessToken ? {authorization: 'Bearer ' + this.gateway.accessToken} : {}),
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OperationError('call_onebot_api', httpFailure(response.status));
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || body.status !== 'ok' || body.retcode !== 0) {
      throw new OperationError('call_onebot_api', 'invalid_response');
    }
    return body.data;
  }

  private async downloadMediaUrl(rawUrl: string, signal: AbortSignal): Promise<DownloadedMedia> {
    const initial = URL.parse(rawUrl);
    const gatewayOrigin = URL.parse(this.gateway.httpUrl)?.origin;
    if (!initial || (!isPublicHttpUrl(initial) && initial.origin !== gatewayOrigin)) {
      throw new OperationError('validate_media_url', 'permission_denied');
    }
    let currentUrl = initial;
    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
      const candidate = await this.fetchImpl(currentUrl, {
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS)]),
      });
      if (REDIRECT_STATUSES.has(candidate.status)) {
        const location = candidate.headers.get('location');
        await candidate.body?.cancel();
        if (hop === MAX_MEDIA_REDIRECTS) {
          throw new OperationError('download_onebot_media', 'request_rejected', {status: candidate.status});
        }
        const nextUrl = location ? URL.parse(location, currentUrl) : null;
        if (!nextUrl || !isPublicHttpUrl(nextUrl)) {
          throw new OperationError('validate_media_url', 'permission_denied');
        }
        currentUrl = nextUrl;
        continue;
      }
      response = candidate;
      break;
    }
    if (!response || !response.ok || !response.body) {
      await response?.body?.cancel();
      throw new OperationError('download_onebot_media', response ? httpFailure(response.status) : 'invalid_response',
        response ? {status: response.status} : undefined);
    }
    const contentLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_FETCH_BYTES) {
      await response.body.cancel();
      throw new OperationError('download_onebot_media', 'request_rejected');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_FETCH_BYTES) throw new OperationError('download_onebot_media', 'request_rejected');
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {bytes, mediaType: response.headers.get('content-type')?.split(';', 1)[0].trim() || undefined};
  }
}
