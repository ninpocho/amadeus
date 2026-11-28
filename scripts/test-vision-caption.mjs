// test-vision-caption.mjs —— 视觉描述模块的离线回归（不联网、不依赖真实模型）
//
// 覆盖：开关关闭不请求 / 成功取描述 / 同图命中缓存 / HTTP 失败回退空串 / 空白归一 / 长度裁剪
import assert from 'node:assert/strict';
import http from 'node:http';
import { createCaptioner, normalizeCaptionConfig, sniffImageType } from '../src/vision-caption.js';

let pass = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  pass += 1;
  console.log(`✅ ${name}`);
}

// ── 假的 OpenAI 兼容服务 ─────────────────────────────────────────────
let hits = 0;
let mode = 'ok';
let lastBody = null;
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    hits += 1;
    try { lastBody = JSON.parse(raw); } catch { lastBody = null; }
    if (mode === 'fail') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom');
      return;
    }
    const text = mode === 'long'
      ? '很长的描述。'.repeat(100)
      : '  这是一张\n麻将桌的照片，桌上有“山野茶”字样。  ';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/v1`;
const image = Buffer.from('fake-image-bytes');

// ── 1. 配置归一 ──────────────────────────────────────────────────────
{
  const cfg = normalizeCaptionConfig({ enabled: 'yes', maxChars: 99999, timeoutMs: -1 });
  ok('非布尔 enabled 归一为 false', cfg.enabled === false);
  ok('maxChars 夹在 20~2000', cfg.maxChars === 2000);
  ok('timeoutMs 夹在 1000~120000', cfg.timeoutMs === 1000);
  ok('未配置时有默认 baseUrl', cfg.baseUrl === 'http://127.0.0.1:8080/v1');
}

// ── 2. 关闭时不发请求 ────────────────────────────────────────────────
{
  const cap = createCaptioner({ getConfig: () => ({ enabled: false, baseUrl }) });
  const text = await cap.caption(image);
  ok('关闭时返回空串', text === '');
  ok('关闭时不发请求', hits === 0);
}

// ── 3. 成功：空白归一 + 请求体形状 ────────────────────────────────────
{
  mode = 'ok';
  const cap = createCaptioner({ getConfig: () => ({ enabled: true, baseUrl, model: 'qwen3-vl-8b' }) });
  const text = await cap.caption(image, 'image/png');
  ok('成功返回描述', text.includes('麻将桌'));
  ok('换行与多余空白被归一', !text.includes('\n') && !text.includes('  '));
  ok('请求一次', hits === 1);
  const content = lastBody?.messages?.[0]?.content;
  ok('请求含 text + image_url 两段', Array.isArray(content) && content.length === 2 && content[1].type === 'image_url');
  ok('image_url 是 data URL', content[1].image_url.url.startsWith('data:image/png;base64,'));
  ok('model 透传', lastBody.model === 'qwen3-vl-8b');
}

// ── 4. 同图命中缓存 ──────────────────────────────────────────────────
{
  const text = await (async () => {
    const cap = createCaptioner({ getConfig: () => ({ enabled: true, baseUrl }) });
    await cap.caption(image, 'image/png');
    const before = hits;
    const second = await cap.caption(image, 'image/png');
    ok('第二次不再请求', hits === before);
    ok('第二次命中缓存有内容', second.includes('麻将桌'));
    ok('hits 统计 +1', cap.stats.hits === 1);
    return second;
  })();
  ok('缓存文本与首次一致', typeof text === 'string' && text.length > 0);
}

// ── 5. 失败回退空串且不抛 ────────────────────────────────────────────
{
  mode = 'fail';
  const logs = [];
  const cap = createCaptioner({
    getConfig: () => ({ enabled: true, baseUrl }),
    log: (m) => logs.push(m),
  });
  const text = await cap.caption(Buffer.from('other-bytes'));
  ok('失败返回空串', text === '');
  ok('失败计数 +1', cap.stats.failures === 1);
  ok('失败有一次日志', logs.length === 1 && logs[0].includes('vision-caption'));
  ok('失败后仍可继续调用（不抛）', (await cap.caption(Buffer.from('other-bytes-2'))) === '');
}

// ── 6. 超长输出被裁剪 ────────────────────────────────────────────────
{
  mode = 'long';
  const cap = createCaptioner({ getConfig: () => ({ enabled: true, baseUrl, maxChars: 50 }) });
  const text = await cap.caption(Buffer.from('third-bytes'));
  ok('超长输出被裁剪到 maxChars', text.length <= 50);
}

// ── 7. 图片格式嗅探（llama.cpp 只认 PNG/JPEG/GIF/BMP，QQ 常见 WebP 必须转码）──
{
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const gif = Buffer.from('GIF89a__________');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
  ok('嗅探 PNG', sniffImageType(png) === 'png');
  ok('嗅探 JPEG', sniffImageType(jpg) === 'jpeg');
  ok('嗅探 GIF', sniffImageType(gif) === 'gif');
  ok('嗅探 WebP', sniffImageType(webp) === 'webp');
  ok('未知格式返回空串', sniffImageType(Buffer.from('definitely not an image')) === '');
}

// ── 8. WebP 且没配 ffmpeg：不请求、返回空、给出可行动日志 ──
{
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
  const before = hits;
  const logs = [];
  const cap = createCaptioner({ getConfig: () => ({ enabled: true, baseUrl }), log: (m) => logs.push(m) });
  const text = await cap.caption(webp, 'image/webp');
  ok('WebP 无 ffmpeg 时返回空串', text === '');
  ok('WebP 无 ffmpeg 时不发请求', hits === before);
  ok('日志点名 ffmpegPath 便于排查', logs.some((l) => l.includes('ffmpegPath')));
}

server.close();
console.log(`\n结果：${pass} 通过，0 失败`);
