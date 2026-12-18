const {createElement: h, useCallback, useEffect, useRef, useState} = require('react');
const WORKBENCH_ID = 'amadeus';
const startupEndpoint = '/api/amadeus/desktop-startup';
const chattingEndpoint = '/api/amadeus/chatting-config';
const diagnosticsEndpoint = '/api/amadeus/diagnostics';
const memoryEndpoint = '/api/amadeus/memory';

let openAmadeusWorkbench = null;
const workbenchListeners = new Set();

function setWorkbenchOpener(fn) {
  openAmadeusWorkbench = fn;
  for (const listener of workbenchListeners) listener(() => fn);
}

function useWorkbenchOpener() {
  const [opener, setOpener] = useState(() => openAmadeusWorkbench);
  useEffect(() => {
    setOpener(() => openAmadeusWorkbench);
    workbenchListeners.add(setOpener);
    return () => {
      workbenchListeners.delete(setOpener);
    };
  }, []);
  return opener;
}

const gatewayStatus = {
  idle: '等待连接',
  starting: '正在启动 SnowLuma',
  'waiting-account': '等待指定机器人登录 QQ',
  'waiting-onebot': '等待机器人 OneBot 就绪',
  verified: '机器人账号已确认，等待 WebSocket',
  configuration: '请检查机器人 QQ、SnowLuma 安装目录和地址配置',
  authentication: '请登录 SnowLuma 并保存凭据',
  'two-factor': 'SnowLuma 要求二次验证，请在控制台完成连接',
  'credential-store': '无法访问 Windows 凭据管理器',
  'wrong-account': 'OneBot 当前账号与机器人配置不一致',
  'ambiguous-account': '检测到多个匹配的机器人进程',
  timeout: '连接超时，请确认机器人已登录后重试',
  failed: 'SnowLuma 启动或连接失败',
};

const credentialErrors = {
  authentication: '控制台登录失败。请检查密码，或先在 SnowLuma 完成首次改密。',
  configuration: '请检查 SnowLuma 安装目录和控制台地址。',
  'two-factor': 'SnowLuma 要求二次验证，请在控制台连接机器人。',
  'credential-store': 'Windows 凭据管理器未能保存密码。',
  'legacy-cleanup': '凭据已保存，请手动移除旧配置中的 webUiPassword 字段。',
};

const modeLabels = {
  mentionOnly: '仅点名',
  restrained: '潜水克制',
  natural: '自然群友',
  lively: '活跃',
};

const outcomeLabels = {
  wake: '唤醒',
  below_threshold: '未达阈值',
  mention_only: '仅点名模式拦截',
  closure_cooldown: '收尾冷静期内',
  at_other: '@其他群友拦截',
  quote_other: '引用他人拦截',
  junk: '水贴/表情过滤',
  spam: '刷屏/指令过滤',
  quiet_hours: '静音作息拦截',
  fish_burst: '多 Bot 互刷拦截',
  owner_busy: '主人私聊优先跳过',
};

const driverLabels = {
  direct: '直呼',
  chorus: '接梗起哄',
  question: '提问求助',
  continuity: '连续接话',
  interest: '兴趣命中',
  proactive: '主动发起',
};

const tierLabels = {
  stranger: '初识',
  familiar: '脸熟',
  regular: '常客',
  close: '熟络',
};

const borderStyle = '1px solid color-mix(in srgb, currentColor 18%, transparent)';
const cardStyle = {
  border: borderStyle,
  borderRadius: '8px',
  padding: '12px',
  marginTop: '10px',
};
const rowStyle = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '8px',
  alignItems: 'center',
  marginTop: '8px',
};

async function apiJson(url, body, cancellation, timeoutMs = 10_000) {
  const options = body !== undefined ? {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
    body: JSON.stringify(body),
  } : {};
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
  const response = await fetch(url, {...options, credentials: 'same-origin', cache: 'no-store', signal});
  if (!response.ok) {
    const errBody = await response.json().catch(() => null);
    throw new Error(errBody?.error || ('请求失败 (' + response.status + ')'));
  }
  return response.json();
}

function requestStartup(body, cancellation) {
  return apiJson(startupEndpoint, body, cancellation, body?.snowLumaPassword ? 60_000 : 10_000);
}

function formatTime(ts) {
  if (!ts || !Number.isFinite(ts)) return '-';
  return new Date(ts).toLocaleString();
}

function maskQq(qqId) {
  const str = String(qqId || '');
  if (str.length <= 4) return str;
  return str.slice(0, 2) + '***' + str.slice(-2);
}

const personaExample = JSON.stringify({
  base: 'persona/amadeus.md',
  groups: {},
}, null, 2);
