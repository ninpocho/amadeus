// 独白看门狗：连续 5 分钟只有她说话、没人回 → 暂停 + 告警。
// 关键判据是"没人接"，不是"发得多"——正常分条汇报也会连发 3 条。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateMonologue, monologueAlertText, normalizeMonologueGuard } from '../src/monologue-guard.js';

const now = 1_000_000_000;
const WINDOW = 5 * 60 * 1000;

// ── 配置归一化 ─────────────────────────────────────────────────────────────
assert.deepEqual(normalizeMonologueGuard({}), { enabled: true, windowMs: WINDOW, minSends: 3, suspendMs: 30 * 60 * 1000, alertCooldownMs: 30 * 60 * 1000 });
assert.equal(normalizeMonologueGuard({ enabled: false }).enabled, false);
assert.equal(normalizeMonologueGuard({ windowMs: 1 }).windowMs, 60_000, '窗口下限 1 分钟');
assert.equal(normalizeMonologueGuard({ windowMs: 9_999_999 }).windowMs, 3_600_000, '窗口上限 1 小时');
assert.equal(normalizeMonologueGuard({ minSends: 1 }).minSends, 2, '条数下限 2');
assert.equal(normalizeMonologueGuard({ minSends: 999 }).minSends, 50);

// ── 触发 ───────────────────────────────────────────────────────────────────
// 3 条都在窗口内，且最后一条别人消息早于她的第一条 → 独白
const fired = evaluateMonologue({
  sendTimes: [now - 240_000, now - 120_000, now - 10_000],
  lastIncomingAt: now - 300_000,
  now,
});
assert.equal(fired.triggered, true);
assert.equal(fired.selfSends, 3);
assert.match(fired.reason ?? '', /只有我在说话/);

// 没人说过话（lastIncomingAt=0）也触发
assert.equal(evaluateMonologue({ sendTimes: [now - 200_000, now - 100_000, now - 1_000], lastIncomingAt: 0, now }).triggered, true);

// 有人回了一句（在她第一条之后）→ 不算独白
assert.equal(evaluateMonologue({
  sendTimes: [now - 240_000, now - 120_000, now - 10_000],
  lastIncomingAt: now - 60_000,
  now,
}).triggered, false, '有人在她之后说话就不是独白');

// 条数不够
assert.equal(evaluateMonologue({ sendTimes: [now - 120_000, now - 10_000], lastIncomingAt: 0, now }).triggered, false);

// 窗口外的旧记录不算
assert.equal(evaluateMonologue({
  sendTimes: [now - 400_000, now - 300_000, now - 200_000],
  lastIncomingAt: 0,
  now,
}).triggered, false, '5 分钟窗口外的不计入');

// 关闭开关
assert.equal(evaluateMonologue({ sendTimes: [now, now, now], lastIncomingAt: 0, now, config: { enabled: false } }).triggered, false);

// 自定义条数/窗口
assert.equal(evaluateMonologue({
  sendTimes: [now - 1000, now - 2000],
  lastIncomingAt: 0,
  now,
  config: { minSends: 2, windowMs: 60_000 },
}).triggered, true);

// ── 告警文案 ───────────────────────────────────────────────────────────────
const text = monologueAlertText({ selfSends: 3 }, { windowMs: WINDOW, suspendMs: 30 * 60 * 1000 });
assert.match(text, /5 分钟内只有我在说话（3 条）/);
assert.match(text, /暂停该会话的自动唤醒 30 分钟/);
assert.match(text, /回复任意一句即可恢复/);

// ── bridge 接线 ────────────────────────────────────────────────────────────
const bridge = fs.readFileSync(path.resolve('src/bridge.js'), 'utf8');
assert.ok(bridge.includes("from './monologue-guard.js'"), 'bridge 必须 import 独白看门狗');
assert.ok(bridge.includes('function checkMonologueGuardV2('), '必须有 checkMonologueGuardV2');
assert.ok(bridge.includes('checkMonologueGuardV2(key, st, now'), '每次成功发送后必须检查');
assert.ok(bridge.includes('st.wakeSuspendedUntil = Math.max('), '命中后必须暂停自动唤醒');
assert.ok(bridge.includes('monologueAlertText('), '必须给主人发告警');

console.log('✅ 独白看门狗（monologue-guard）通过');
