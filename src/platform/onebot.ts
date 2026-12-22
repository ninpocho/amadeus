import { readFile, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../config.js';
import { validId } from '../config.js';
import type {
  DownloadedMedia,
  ImageMessagePart,
  MediaSource,
  MessagePart,
  PlatformMessage,
  PlatformPort,
  PlatformRun,
  ReplyTarget,
  SendReceipt,
} from '../core/contracts.js';
import { parseConversationKey } from '../core/conversation.js';
import { isPublicHttpUrl } from '../media/link-guard.js';
import { isRecord } from '../record.js';
import { requireOneBotAccount } from './onebot-account.js';
import {
  asIdString,
  asString,
  clipExcerpt,
  decodeMessage,
  decodeMessageBody,
  summarizeParts,
} from './onebot-codec.js';
import { failureReason, httpFailure, OperationError, type FailureReason } from '../failure.js';
import { logEvent } from '../log.js';

export { decodeMessage } from './onebot-codec.js';

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
const MEDIA_FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_BYTES = 20 * 1024 * 1024;
const MAX_MEDIA_REDIRECTS = 3;
const REPLY_LOOKUP_TIMEOUT_MS = 2_000;
const MAX_TRACKED_MESSAGES = 400;
const MAX_REPLY_IMAGE_REFS = 9;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface CachedMessageSummary {
  senderId: string;
  senderName?: string;
  excerpt?: string;
  isSelf: boolean;
  imageParts?: readonly ImageMessagePart[];
}

function extractLightImageParts(parts: readonly MessagePart[]): ImageMessagePart[] {
  const refs: ImageMessagePart[] = [];
  for (const part of parts) {
    if (part.type !== 'image') continue;
    const {url, file, fileId, mediaType} = part.source;
    if (!url && !file && !fileId) continue;
    refs.push({
      type: 'image',
      source: {
        ...(url ? {url} : {}),
        ...(file ? {file} : {}),
        ...(fileId ? {fileId} : {}),
        ...(mediaType ? {mediaType} : {}),
      },
      ...(part.name ? {name: part.name} : {}),
    });
    if (refs.length >= MAX_REPLY_IMAGE_REFS) break;
  }
  return refs;
}

export class OneBotPlatform implements PlatformPort {
  private running = false;
  private readonly sentMessageIds = new Set<string>();
  private readonly seenMessages = new Map<string, CachedMessageSummary>();

  constructor(
    private readonly gateway: Config['snow'],
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly createSocket: (endpoint: URL) => WebSocket = endpoint => new WebSocket(endpoint),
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
      const socket = this.createSocket(endpoint);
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
      const pendingByConversation = new Map<string, Promise<void>>();
      const receiveFrame = (event: MessageEvent<unknown>) => {
        const data = event.data instanceof ArrayBuffer ? Buffer.from(event.data).toString('utf8') : event.data;
        if (typeof data !== 'string') return;
        let body: unknown;
        try { body = JSON.parse(data); }
        catch { return; }
        let message: PlatformMessage | undefined;
        try {
          message = decodeMessage(body);
          if (!message || (this.gateway.bot && message.selfId !== this.gateway.bot)) return;
        } catch (error) {
          finish({error});
          return;
        }
        this.rememberMessage(message);
        const {conversationId} = message;
        const previous = pendingByConversation.get(conversationId);
        if (!previous && !message.replyTo?.messageId) {
          try {
            if (!ended && !signal.aborted) receive(message);
          } catch (error) {
            if (!ended && !signal.aborted) finish({error});
          }
          return;
        }
        const current = (previous ?? Promise.resolve())
          .then(async () => {
            if (ended || signal.aborted) return;
            const enriched = await this.enrichReplyTarget(message!, signal);
            if (!ended && !signal.aborted) receive(enriched);
          })
          .catch(error => {
            if (!ended && !signal.aborted) finish({error});
          })
          .finally(() => {
            if (pendingByConversation.get(conversationId) === current) {
              pendingByConversation.delete(conversationId);
            }
          });
        pendingByConversation.set(conversationId, current);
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
      if (isRecord(body) && body.status === 'ok' && body.retcode === 0) {
        const sentId = isRecord(body.data) ? asIdString(body.data.message_id) : undefined;
        if (sentId) this.rememberSentMessage(conversationId, sentId, text);
        return {status: 'sent'};
      }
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

  private rememberSentMessage(conversationId: string, messageId: string, text: string): void {
    if (this.sentMessageIds.has(messageId)) this.sentMessageIds.delete(messageId);
    this.sentMessageIds.add(messageId);
    if (this.sentMessageIds.size > MAX_TRACKED_MESSAGES) {
      const oldest = this.sentMessageIds.values().next().value;
      if (oldest !== undefined) this.sentMessageIds.delete(oldest);
    }
    this.cacheMessage(`${conversationId}:${messageId}`, {
      senderId: this.gateway.bot || '',
      excerpt: clipExcerpt(text),
      isSelf: true,
    });
  }

  private cacheMessage(key: string, summary: CachedMessageSummary): void {
    if (this.seenMessages.has(key)) this.seenMessages.delete(key);
    this.seenMessages.set(key, summary);
    if (this.seenMessages.size > MAX_TRACKED_MESSAGES) {
      const oldest = this.seenMessages.keys().next().value;
      if (oldest !== undefined) this.seenMessages.delete(oldest);
    }
  }

  private rememberMessage(message: PlatformMessage): void {
    if (!message.messageId) return;
    const imageParts = extractLightImageParts(message.parts);
    this.cacheMessage(`${message.conversationId}:${message.messageId}`, {
      senderId: message.senderId,
      senderName: message.senderName,
      excerpt: clipExcerpt(message.text) ?? summarizeParts(message.parts),
      isSelf: message.senderId === message.selfId,
      ...(imageParts.length > 0 ? {imageParts} : {}),
    });
  }

  private async enrichReplyTarget(message: PlatformMessage, signal: AbortSignal): Promise<PlatformMessage> {
    const replyToId = message.replyTo?.messageId;
    if (!replyToId) return message;

    const cacheKey = `${message.conversationId}:${replyToId}`;
    const cached = this.seenMessages.get(cacheKey);
    if (this.sentMessageIds.has(replyToId)) {
      const replyTo: ReplyTarget = {
        messageId: replyToId,
        senderId: message.selfId,
        ...(cached?.senderName ? {senderName: cached.senderName} : {}),
        ...(cached?.excerpt ? {excerpt: cached.excerpt} : {}),
        ...(cached?.imageParts?.length ? {imageParts: cached.imageParts} : {}),
        isSelf: true,
      };
      return {...message, replyTo};
    }
    if (cached) {
      const replyTo: ReplyTarget = {
        messageId: replyToId,
        senderId: cached.senderId,
        ...(cached.senderName ? {senderName: cached.senderName} : {}),
        ...(cached.excerpt ? {excerpt: cached.excerpt} : {}),
        ...(cached.imageParts?.length ? {imageParts: cached.imageParts} : {}),
        isSelf: cached.isSelf,
      };
      return {...message, replyTo};
    }

    try {
      const numericId = /^\d+$/.test(replyToId) && Number.isSafeInteger(Number(replyToId)) ? Number(replyToId) : replyToId;
      const data = await this.callOneBotApi('get_msg', {message_id: numericId}, AbortSignal.any([signal, AbortSignal.timeout(REPLY_LOOKUP_TIMEOUT_MS)]));
      if (!isRecord(data)) return message;
      const senderId = (isRecord(data.sender) ? asIdString(data.sender.user_id) : undefined) ?? asIdString(data.user_id);
      const senderName = isRecord(data.sender)
        ? asString(data.sender.card)?.trim() || asString(data.sender.nickname)?.trim() || undefined
        : undefined;
      const decoded = decodeMessageBody(data.message ?? data.raw_message, message.selfId);
      const excerpt = clipExcerpt(decoded.text) ?? summarizeParts(decoded.parts);
      const imageParts = extractLightImageParts(decoded.parts);
      const isSelf = senderId !== undefined ? senderId === message.selfId : undefined;
      if (senderId) {
        this.cacheMessage(cacheKey, {
          senderId,
          senderName,
          excerpt,
          isSelf: Boolean(isSelf),
          ...(imageParts.length > 0 ? {imageParts} : {}),
        });
      }
      const replyTo: ReplyTarget = {
        messageId: replyToId,
        ...(senderId ? {senderId} : {}),
        ...(senderName ? {senderName} : {}),
        ...(excerpt ? {excerpt} : {}),
        ...(imageParts.length > 0 ? {imageParts} : {}),
        ...(isSelf !== undefined ? {isSelf} : {}),
      };
      return {...message, replyTo};
    } catch (error) {
      if (signal.aborted) throw error;
      return message;
    }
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
