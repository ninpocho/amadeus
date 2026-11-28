/**
 * 「独白」看门狗（2026-11-27 用户要求）。
 *
 * 现象：死循环/回访风暴时，她会连续发消息而**没有任何人回复**，
 * 而成本闸门（¥30/24h）要等到很晚才拦，期间一直烧钱。
 *
 * 判据（纯逻辑，零 I/O）：
 *   · 窗口内（默认 5 分钟）她自己发了 >= minSends 条（默认 3）；
 *   · 且窗口内**没有任何别人的消息**（lastIncomingAt 早于窗口起点）。
 * 命中 → 由 bridge 暂停该会话的自动唤醒并告警；不会永久静音，冷却后可恢复。
 *
 * 为什么不用"连续 N 条"：她正常也可能连发 3 条（分条发送），
 * 关键是"没人接"——所以必须同时满足"有她的话"和"没别人的话"。
 */

export const DEFAULT_MONOLOGUE_GUARD = Object.freeze({
  enabled: true,
  /** 观察窗口：5 分钟 */
  windowMs: 5 * 60 * 1000,
  /** 窗口内至少发这么多条才算独白 */
  minSends: 3,
  /** 命中后暂停自动唤醒的时长（30 分钟） */
  suspendMs: 30 * 60 * 1000,
  /** 告警去重：同一会话 30 分钟内只提醒一次 */
  alertCooldownMs: 30 * 60 * 1000,
});

const clampInt = (value, fallback, min, max) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

export function normalizeMonologueGuard(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: src.enabled !== false,
    windowMs: clampInt(src.windowMs, DEFAULT_MONOLOGUE_GUARD.windowMs, 60_000, 3_600_000),
    minSends: clampInt(src.minSends, DEFAULT_MONOLOGUE_GUARD.minSends, 2, 50),
    suspendMs: clampInt(src.suspendMs, DEFAULT_MONOLOGUE_GUARD.suspendMs, 60_000, 24 * 3_600_000),
    alertCooldownMs: clampInt(src.alertCooldownMs, DEFAULT_MONOLOGUE_GUARD.alertCooldownMs, 60_000, 24 * 3_600_000),
  };
}

/**
 * @param {object} o
 * @param {number[]} o.sendTimes          她最近发消息的时间戳
 * @param {number} o.lastIncomingAt       最后一条**别人**消息的时间
 * @param {number} o.now
 * @param {object} o.config               normalizeMonologueGuard() 的结果
 * @returns {{triggered:boolean, selfSends:number, silentMs:number, reason?:string}}
 */
export function evaluateMonologue({ sendTimes = [], lastIncomingAt = 0, now = Date.now(), config = DEFAULT_MONOLOGUE_GUARD } = {}) {
  const cfg = normalizeMonologueGuard(config);
  const pass = { triggered: false, selfSends: 0, silentMs: 0 };
  if (!cfg.enabled) return pass;
  const times = (Array.isArray(sendTimes) ? sendTimes : [])
    .map(Number)
    .filter((t) => Number.isFinite(t) && t > 0 && now - t <= cfg.windowMs)
    .sort((a, b) => a - b);
  if (times.length < cfg.minSends) return { ...pass, selfSends: times.length };
  const windowStart = now - cfg.windowMs;
  const firstSelf = times[0];
  // 窗口内有人说过话（且在她第一条之后）就不算独白。
  const lastIn = Number(lastIncomingAt) || 0;
  if (lastIn >= windowStart && lastIn > firstSelf) {
    return { ...pass, selfSends: times.length, silentMs: Math.max(0, now - lastIn) };
  }
  const silentMs = lastIn > 0 ? Math.max(0, now - lastIn) : now - firstSelf;
  return {
    triggered: true,
    selfSends: times.length,
    silentMs,
    reason: `最近 ${Math.round(cfg.windowMs / 60000)} 分钟内只有我在说话（${times.length} 条），没有任何人回复`,
  };
}

/** 给主人的告警文案（一次成型，便于测试）。 */
export function monologueAlertText(result, config = DEFAULT_MONOLOGUE_GUARD) {
  const cfg = normalizeMonologueGuard(config);
  const seconds = Math.round(cfg.windowMs / 1000);
  return `【SurfCore 告警】检测到 ${Math.round(seconds / 60)} 分钟内只有我在说话（${result.selfSends ?? '?'} 条），且没有任何人回复。`
    + `\n已自动暂停该会话的自动唤醒 ${Math.round(cfg.suspendMs / 60000)} 分钟，避免死循环继续消耗。`
    + '\n如果这是正常对话（比如我在分条汇报），回复任意一句即可恢复。';
}
