// 2026-11-01 验收报告 A–D 的回归：结构化 403 / 密钥打码 / 目的历史不串文案 / 超时 code 必填。
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

// 1) 明确密钥形态：必须打码；正常文本/哈希不能误伤
{
  const { SECRET_TOKEN_RE, SENSITIVE_RE } = await import('../src/sensitive.js');
  const { TokenRedactor } = await import('../src/bridge/logger.js');
  const hits = (text) => new RegExp(SECRET_TOKEN_RE.source, 'g').test(text);
  ok(hits('github_pat_11ABCDEFG0123456789_abcdefghijklmnop'), 'github_pat_ 被识别');
  ok(hits('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), 'ghp_ 被识别');
  ok(hits('sk-proj-abcdefghijklmnopqrstuvwxyz'), 'sk- 被识别');
  ok(hits('AKIAABCDEFGHIJKLMNOP'), 'AKIA 被识别');
  ok(hits('Bearer abcdefghijklmnopqrstuvwxyz.012345'), 'Bearer 被识别');
  ok(!hits('这是普通消息，没有密钥'), '普通消息不误伤');
  ok(!hits('d41d8cd98f00b204e9800998ecf8427e'), '32 位 md5 不误伤');
  const redactor = new TokenRedactor(SENSITIVE_RE, SECRET_TOKEN_RE);
  const credential = 'ghp_' + 'x'.repeat(25);
  ok(redactor.redactKnownTokensOnly(`输入 ${credential}`) === '输入 ***', '仅脱敏令牌的路径也打码密钥');
}

// 2) 目的历史：silent/failed 不继承上一次文案，并记录 skipReason
{
  const { createPurposeState, applyPurposeOutcome, DEFAULT_PURPOSE_CONFIG } = await import('../src/purpose-engine.js');
  const now = Date.now();
  const state = createPurposeState(now);
  applyPurposeOutcome(state, {
    now, config: DEFAULT_PURPOSE_CONFIG, outcome: 'sent', text: '今天想问你一件事',
    planned: { text: '计划', need: 'play' },
  });
  ok(state.lastText === '今天想问你一件事', 'sent 记录真实文案');
  applyPurposeOutcome(state, {
    now: now + 1000, config: DEFAULT_PURPOSE_CONFIG, outcome: 'silent', text: '', skipReason: 'model-silent',
    planned: { text: '计划', need: 'play' },
  });
  ok(state.lastText === '', 'silent 清空 lastText（不沿用上一句）', state.lastText);
  const last = state.history[state.history.length - 1];
  ok(last.text === '' && last.skipReason === 'model-silent', 'silent 历史 text 为空 + skipReason', JSON.stringify(last));
  ok(state.lastSkipReason === 'model-silent', '快照带 lastSkipReason');
}

// 3) 通知和超时提醒的 HTTP 契约
{
  const h = await bridgeHarness();
  try {
    const key = 'group:456';
    await h.ensureSession(key);
    const token = h.getSocialV2State(key).agentToken;
    const server = h.startConsoleServer();
    try {
      if (!server.listening) await once(server, 'listening');
      const base = `http://127.0.0.1:${server.address().port}`;
      const post = (endpoint, headers = {}) => fetch(base + endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token', ...headers },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      });
      for (const endpoint of ['/api/notify/owner', '/api/notice/timeout']) {
        const response = await post(endpoint, { 'x-agent-token': token });
        const body = await response.json();
        ok(response.status === 403 && body.code === 'CONSOLE_ONLY' && Boolean(body.hint),
          `${endpoint} 拒绝会话调用并返回 code/hint`);
      }
      const response = await post('/api/notice/timeout');
      const body = await response.json();
      ok(response.status === 400 && body.code === 'TIMEOUT_CODE_REQUIRED' && Boolean(body.hint),
        '控制台提交超时提醒时缺少 code 返回结构化 400');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    await h.close();
  }
}

{
  const bridge = fs.readFileSync(path.resolve('src/bridge.js'), 'utf8');
  ok(bridge.includes('noteSecretInInbound'), '入站密钥检测存在');
  ok(bridge.includes('new TokenRedactor(SENSITIVE_RE, SECRET_TOKEN_RE)'), '日志/活动脱敏使用 SECRET_TOKEN_RE');
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ 验收报告 A–D 回归通过');
