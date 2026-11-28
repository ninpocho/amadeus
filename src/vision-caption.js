// vision-caption.js —— 图片 → 文字描述。
//
// 用途：聊天模型不支持 image 输入时，给桥接一个「外挂视觉」：
//   图片字节 → OpenAI 兼容 /v1/chat/completions → 一段中文描述 → 以文本注入。
// 后端可以是 llama.cpp / LM Studio / Ollama / 云端，只要兼容 OpenAI 协议。
//
// 设计约束：
//   · 纯函数式依赖注入（fetch 可替换），便于单测，不在模块里读全局配置；
//   · 失败一律返回 ''（调用方退回原来的「[图片] 标签」），绝不抛异常打断回合；
//   · 同一张图按 sha1 缓存，重复图不重复调用（群里常见刷同一张图）；
//   · 日志节流：视觉服务没起时不能每张图刷一行。
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

export const DEFAULT_CAPTION_PROMPT = '用中文简洁描述这张图片的内容（1~3 句），说清主体、场景和关键细节；图里有文字就摘录最重要的那几处。不要编造看不见的东西。';

// llama.cpp 的 mtmd 走 stb_image：支持 PNG/JPEG/GIF/BMP，不支持 WebP / HEIF。
// QQ 的图片大量是 WebP，所以非支持格式必须先转码，否则服务端回
// 400 "Failed to load image or audio file"。
const NATIVE_TYPES = new Set(['png', 'jpeg', 'gif', 'bmp']);

/** 按 magic bytes 判断真实格式；未知返回 ''。不信任调用方给的 MIME。 */
export function sniffImageType(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'heif';
  return '';
}

export function mimeOfType(type) {
  if (type === 'png') return 'image/png';
  if (type === 'jpeg') return 'image/jpeg';
  if (type === 'gif') return 'image/gif';
  if (type === 'bmp') return 'image/bmp';
  if (type === 'webp') return 'image/webp';
  if (type === 'heif') return 'image/heic';
  return '';
}

/**
 * 用 ffmpeg 把任意图片转成 PNG（只取第一帧）。
 * 失败/超时/没有 ffmpeg 都返回 null，调用方回退为「不识别」。
 */
export function transcodeToPng(buffer, { ffmpegPath, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    if (!ffmpegPath) { resolve(null); return; }
    let child;
    try {
      child = spawn(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error',
        '-i', 'pipe:0',
        '-frames:v', '1',
        '-f', 'image2pipe', '-vcodec', 'png',
        'pipe:1',
      ], { windowsHide: true });
    } catch { resolve(null); return; }

    const chunks = [];
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), Math.max(1000, timeoutMs));

    child.stdout.on('data', (c) => { chunks.push(c); });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code === 0 && chunks.length) finish(Buffer.concat(chunks));
      else finish(null);
    });
    child.stdin.on('error', () => { });
    child.stdin.end(buffer);
  });
}

const HARD_DEFAULTS = {
  enabled: false,
  baseUrl: 'http://127.0.0.1:8080/v1',
  model: '',
  apiKey: '',
  prompt: DEFAULT_CAPTION_PROMPT,
  maxChars: 300,
  timeoutMs: 20000,
  cacheSize: 200,
  // 两次调用之间的最小间隔（毫秒），0 = 不限。用于压低本地服务的瞬时压力。
  minIntervalMs: 0,
  // 非 PNG/JPEG/GIF/BMP 的图片（QQ 常见 WebP）用 ffmpeg 转码后再送识别。
  ffmpegPath: '',
  transcodeTimeoutMs: 20000,
};

function toInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toStr(value, fallback, maxLen) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return fallback;
  return s.slice(0, maxLen);
}

/** 把用户配置补齐成完整对象；未知字段丢弃，非法值回落默认。 */
export function normalizeCaptionConfig(raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: input.enabled === true,
    baseUrl: toStr(input.baseUrl, HARD_DEFAULTS.baseUrl, 500),
    model: toStr(input.model, HARD_DEFAULTS.model, 200),
    apiKey: toStr(input.apiKey, '', 500),
    prompt: toStr(input.prompt, DEFAULT_CAPTION_PROMPT, 1000),
    maxChars: toInt(input.maxChars, HARD_DEFAULTS.maxChars, 20, 2000),
    timeoutMs: toInt(input.timeoutMs, HARD_DEFAULTS.timeoutMs, 1000, 120000),
    cacheSize: toInt(input.cacheSize, HARD_DEFAULTS.cacheSize, 0, 2000),
    minIntervalMs: toInt(input.minIntervalMs, HARD_DEFAULTS.minIntervalMs, 0, 60000),
    ffmpegPath: toStr(input.ffmpegPath, HARD_DEFAULTS.ffmpegPath, 500),
    transcodeTimeoutMs: toInt(input.transcodeTimeoutMs, HARD_DEFAULTS.transcodeTimeoutMs, 1000, 120000),
  };
}

/**
 * 创建 captioner。
 * @param {object} opts
 * @param {() => object} opts.getConfig 每次调用时读取最新配置（控制台改配置不用重启）
 * @param {Function} [opts.fetchImpl]   测试注入用
 * @param {Function} [opts.log]         日志函数 (msg) => void
 */
export function createCaptioner({ getConfig = () => ({}), fetchImpl = null, log = () => {}, now = () => Date.now() } = {}) {
  const cache = new Map();
  const stats = { calls: 0, hits: 0, failures: 0, lastMs: 0, lastError: '' };
  let lastErrorLoggedAt = 0;
  let nextAllowedAt = 0;

  const config = () => normalizeCaptionConfig(getConfig());
  const cacheKey = (buffer, mimeType) => createHash('sha1').update(String(mimeType || '')).update(buffer).digest('hex');

  async function caption(buffer, mimeType = 'image/jpeg') {
    const cfg = config();
    if (!cfg.enabled) return '';
    if (!buffer || !buffer.length) return '';

    const key = cacheKey(buffer, mimeType);
    if (cache.has(key)) {
      stats.hits += 1;
      return cache.get(key);
    }

    const waitMs = Math.max(0, nextAllowedAt - now());
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    nextAllowedAt = now() + cfg.minIntervalMs;

    // 格式适配：WebP / HEIF 走 ffmpeg 转 PNG（llama.cpp 的 stb_image 不认）。
    const detected = sniffImageType(buffer);
    let sendBuffer = buffer;
    let sendMime = mimeOfType(detected) || mimeType || 'image/jpeg';
    if (detected && !NATIVE_TYPES.has(detected)) {
      const png = await transcodeToPng(buffer, { ffmpegPath: cfg.ffmpegPath, timeoutMs: cfg.transcodeTimeoutMs });
      if (!png || !png.length) {
        stats.failures += 1;
        stats.lastError = `unsupported image format: ${detected}`;
        const at = now();
        if (at - lastErrorLoggedAt > 60_000) {
          lastErrorLoggedAt = at;
          log(`[vision-caption] 图片是 ${detected}，${cfg.ffmpegPath ? 'ffmpeg 转码失败' : '未配置 ffmpegPath 无法转码'}；已回退为图片标签`);
        }
        return '';
      }
      sendBuffer = png;
      sendMime = 'image/png';
    }

    const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const body = {
      model: cfg.model || 'local',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: cfg.prompt },
          { type: 'image_url', image_url: { url: `data:${sendMime};base64,${sendBuffer.toString('base64')}` } },
        ],
      }],
      max_tokens: Math.max(64, Math.min(1024, cfg.maxChars * 2)),
      temperature: 0.2,
      stream: false,
    };

    const startedAt = now();
    stats.calls += 1;
    try {
      const doFetch = fetchImpl || globalThis.fetch;
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${String(detail).slice(0, 120)}`);
      }
      const json = await res.json();
      const raw = String(json?.choices?.[0]?.message?.content ?? '').trim();
      const text = raw.replace(/\s+/g, ' ').trim().slice(0, cfg.maxChars);
      if (!text) throw new Error('empty caption');
      if (cfg.cacheSize > 0) {
        cache.set(key, text);
        while (cache.size > cfg.cacheSize) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      }
      stats.lastMs = now() - startedAt;
      stats.lastError = '';
      return text;
    } catch (error) {
      stats.failures += 1;
      stats.lastMs = now() - startedAt;
      stats.lastError = String(error?.message ?? error);
      // 同一类错误 60 秒最多记一条：视觉服务没起时不能每张图刷一行日志。
      const at = now();
      if (at - lastErrorLoggedAt > 60_000) {
        lastErrorLoggedAt = at;
        log(`[vision-caption] 识别失败（${stats.lastError}）；已回退为图片标签`);
      }
      return '';
    }
  }

  return {
    enabled: () => config().enabled,
    caption,
    stats,
    clearCache: () => cache.clear(),
  };
}

export const CAPTION_HARD_DEFAULTS = Object.freeze({ ...HARD_DEFAULTS });
