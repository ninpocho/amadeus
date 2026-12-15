import type {
  AgentContentPart,
  ChatMessage,
  DownloadedMedia,
  MediaSource,
  PlatformPort,
} from '../core/contracts.js';
import type { Config } from '../config.js';
import { logEvent, logFailure } from '../log.js';
import { encodeDshImage } from './image.js';
import { canReadLink, resolvePublicHttpUrl, type HostLookup } from './link-guard.js';

export const ENRICHMENT_HEADER = '\n\n【附加媒体解析】\n';

export interface LocalImageFallback {
  describeImage(
    image: {bytes: Uint8Array; mediaType?: string; name?: string},
    signal: AbortSignal,
  ): Promise<string>;
}

export interface AudioTranscriber {
  transcribeAudio(
    audio: {bytes?: Uint8Array; mediaType?: string; durationSec?: number; file?: string},
    signal: AbortSignal,
  ): Promise<string>;
}

export interface LinkReader {
  readLink(
    url: URL,
    context: {audience: 'owner' | 'group'; resolvedAddresses?: readonly string[]},
    signal: AbortSignal,
  ): Promise<string | undefined>;
}

export interface FileReader {
  readFile(
    file: {name: string; size?: number; mime?: string; bytes?: Uint8Array},
    context: {audience: 'owner' | 'group'},
    signal: AbortSignal,
  ): Promise<string | undefined>;
}

export interface MediaProviders {
  imageFallback?: LocalImageFallback;
  audioTranscriber?: AudioTranscriber;
  linkReader?: LinkReader;
  fileReader?: FileReader;
}

export interface MediaPipelineOptions {
  media: Config['media'];
  fetchMedia?: PlatformPort['fetchMedia'];
  providers?: MediaProviders;
  lookupHost?: HostLookup;
}

async function resolveBytes(
  kind: 'image' | 'audio' | 'file',
  source: MediaSource,
  fetchMedia: PlatformPort['fetchMedia'] | undefined,
  signal: AbortSignal,
): Promise<DownloadedMedia | undefined> {
  if (source.data) return {bytes: source.data, mediaType: source.mediaType};
  if (!fetchMedia) return undefined;
  return fetchMedia(kind, source, signal);
}

function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes < 0) return '';
  if (bytes < 1024) return ` (${bytes} B)`;
  if (bytes < 1024 * 1024) return ` (${(bytes / 1024).toFixed(1)} KB)`;
  return ` (${(bytes / (1024 * 1024)).toFixed(1)} MB)`;
}

export async function enrichMessage(
  message: ChatMessage,
  options: MediaPipelineOptions,
  signal: AbortSignal,
): Promise<AgentContentPart[]> {
  const {media, fetchMedia, providers} = options;
  const content: AgentContentPart[] = [];
  const rawTextParts: string[] = [];
  const enrichments: string[] = [];

  for (const part of message.parts) {
    signal.throwIfAborted();
    if (part.type === 'text') {
      if (part.text) {
        rawTextParts.push(part.text);
        content.push({type: 'text', text: part.text});
      }
      continue;
    }

    if (part.type === 'link') {
      const alreadyInText = rawTextParts.some(text => text.includes(part.url));
      const allowedUrl = canReadLink(part.url, message.audience, media.linkAllowlist);
      if (allowedUrl && providers?.linkReader) {
        const resolved = await resolvePublicHttpUrl(allowedUrl, {lookup: options.lookupHost});
        if (!resolved) {
          logEvent('warn', 'media_link_blocked_by_dns', 'read_link');
        } else {
          try {
            const summary = await providers.linkReader.readLink(
              resolved.url,
              {audience: message.audience, resolvedAddresses: resolved.addresses},
              signal,
            );
            if (summary?.trim()) {
              enrichments.push(`[链接内容 ${part.url}]\n${summary.trim()}`);
              continue;
            }
          } catch (error) {
            if (signal.aborted) throw error;
            logFailure('warn', 'media_link_read_failed', 'read_link', error);
          }
        }
      }
      if (!alreadyInText) content.push({type: 'text', text: part.url});
      continue;
    }

    if (part.type === 'image') {
      if (media.imageMode === 'off') {
        enrichments.push(part.name ? `[图片: ${part.name}]` : '[收到一张图片]');
        continue;
      }
      let downloaded: DownloadedMedia | undefined;
      try {
        downloaded = await resolveBytes('image', part.source, fetchMedia, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        logFailure('warn', 'media_image_fetch_failed', 'fetch_image', error);
      }
      if (!downloaded || downloaded.bytes.byteLength > media.maxImageBytes) {
        enrichments.push(downloaded ? '[图片过大，未加载]' : '[图片加载失败]');
        continue;
      }
      if (media.imageMode === 'multimodal') {
        const imageBlock = encodeDshImage(downloaded.bytes, part.name ?? downloaded.name);
        if (imageBlock) {
          content.push(imageBlock);
          continue;
        }
      }
      if (providers?.imageFallback) {
        try {
          const description = await providers.imageFallback.describeImage(
            {bytes: downloaded.bytes, mediaType: downloaded.mediaType, name: part.name},
            signal,
          );
          if (description.trim()) {
            enrichments.push(`[图片内容描述] ${description.trim()}`);
            continue;
          }
        } catch (error) {
          if (signal.aborted) throw error;
          logFailure('warn', 'media_image_fallback_failed', 'describe_image', error);
        }
      }
      enrichments.push(media.imageMode === 'fallback'
        ? '[收到一张图片，当前未启用本地识图]'
        : '[图片格式不支持，当前仅支持 PNG/JPEG/WebP/GIF]');
      continue;
    }

    if (part.type === 'audio') {
      if (providers?.audioTranscriber) {
        try {
          const downloaded = await resolveBytes('audio', part.source, fetchMedia, signal);
          const transcript = await providers.audioTranscriber.transcribeAudio(
            {
              bytes: downloaded?.bytes,
              mediaType: downloaded?.mediaType ?? part.source.mediaType,
              durationSec: part.durationSec,
              file: part.source.file,
            },
            signal,
          );
          if (transcript.trim()) {
            enrichments.push(`[语音转写] ${transcript.trim()}`);
            continue;
          }
        } catch (error) {
          if (signal.aborted) throw error;
          logFailure('warn', 'media_audio_transcribe_failed', 'transcribe_audio', error);
        }
      }
      enrichments.push('[收到一条语音消息，当前暂未启用语音识别]');
      continue;
    }

    if (part.type === 'file') {
      if (providers?.fileReader) {
        try {
          const downloaded = await resolveBytes('file', part.source, fetchMedia, signal);
          const extracted = await providers.fileReader.readFile(
            {name: part.name, size: part.size, mime: part.mime, bytes: downloaded?.bytes},
            {audience: message.audience},
            signal,
          );
          if (extracted?.trim()) {
            enrichments.push(`[文件内容 ${part.name}]\n${extracted.trim()}`);
            continue;
          }
        } catch (error) {
          if (signal.aborted) throw error;
          logFailure('warn', 'media_file_read_failed', 'read_file', error);
        }
      }
      enrichments.push(`[收到文件: ${part.name}${formatSize(part.size)}，当前暂未启用文件读取]`);
    }
  }

  if (enrichments.length) {
    const enrichmentText = enrichments.join('\n');
    const firstTextIndex = content.findIndex(block => block.type === 'text');
    const firstText = firstTextIndex >= 0 ? content[firstTextIndex] : undefined;
    if (firstText?.type === 'text') {
      content[firstTextIndex] = {
        type: 'text',
        text: firstText.text + ENRICHMENT_HEADER + enrichmentText,
      };
    } else {
      content.push({type: 'text', text: ENRICHMENT_HEADER.trimStart() + enrichmentText});
    }
  }

  return content;
}
