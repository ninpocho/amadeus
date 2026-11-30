import { discoverDshLaunchToken } from '../dsh-client.js';
import { normalizeHistoryConfig } from '../history-catchup.js';
import { normalizeCaptionConfig } from '../vision-caption.js';
import { normalizeClosureConfig } from '../conversation-closure.js';
import { normalizeQqFishGuard } from '../fish-guard.js';
import { normalizePurposeConfig } from '../purpose-engine.js';
import { applyPersonaInjectLimit, PERSONA_INJECT_MAX_CHARS_DEFAULT } from '../persona/prompt.js';
import { readConfigObject } from './fs-store.js';

export const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'] as const;
export const REASONING_EFFORT_DEFAULT = 'max';
export type ReasoningEffort = typeof REASONING_EFFORT_OPTIONS[number];

type ConfigRecord = Record<string, unknown>;
type ConfigScalar = boolean | number | string;
type NormalizedFields<T> = {
  [K in keyof T]: T[K] extends boolean ? boolean : T[K] extends number ? number : string;
};

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  const v = String(value ?? '').trim().toLowerCase();
  const effort = REASONING_EFFORT_OPTIONS.find(option => option === v);
  if (effort === undefined) {
    throw new Error(`思考强度只能是 ${REASONING_EFFORT_OPTIONS.join(' / ')}`);
  }
  return effort;
}

// 管理员 QQ（ownerQQ）规范化：空值=未设置；必须是正整数 QQ 号。
export function normalizeOwnerQQ(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

// 白名单/黑名单值规范化：只接受字符串或数字数组，非数组按空列表处理（fail-closed 语义由调用方决定）。
export function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v: unknown) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

// ── 配置 ────────────────────────────────────────────────────────────────────
const SOCIAL_V2_FIELDS = {
  enabled: true,
  // 群里非主人发的 #sl 这类短指令不唤醒 AI；@/引用/主人不受影响（2026-11-03 用户要求）。
  ignoreSpamCommands: true,
  autoReplyCheckMs: 30000,
  agentPreset: 'qq-chat-v2',
  // 会话初始提示词的字数上限，避免首次唤醒意外注入大量文本。
  initialPromptMaxChars: 2000,
};

const SOCIAL_V2_SECTIONS = {
  tools: {

    getSnapshot: true,
    getUnread: true,
    getRecent: true,
    socialState: true,
    sendGroup: true,
    sendPrivate: true,
    reply: true,
    sendBurst: true,
    sendMessage: true,
    waitMessages: true,
    feedback: true,
    getMyRecent: true,
    getMessageDetail: true,
    getActiveMembers: true,
    markRead: true,
    memory: true,
    slangQuery: true,
    slangSubmit: true,
    getImages: true,
    getForwardMsg: true,
    sendPoke: true,
    getSelfImage: true,
    closeConversation: true,
    sendVoice: false
  },
  wake: {
    batchWindowMs: 6000,             // 群聊合并窗口（2026-11-04 用户定 6 秒；原 8 秒）
    batchWindowPrivateMs: 4000,      // 私聊合并窗口（私聊节奏快，8 秒太慢）
    batchWindowDirectMs: 3000,       // @/叫名字/拍一拍：被点名就立刻应
    maxWakePerMinute: 1,
    maxWakePerHour: 12,
    // 重启补唤醒最多叫醒几个会话。默认从 5 降到 3：backlog 冷启动最贵，
    // 先处理最积压的 3 个，其余留到下一轮/自然唤醒，不一次开五个冷会话。
    backlogMaxSessions: 3,
  },
  send: {
    burstEnabled: true,
    burstMaxMessages: 8,
    burstIntervalMinMs: 1000,
    burstIntervalMaxMs: 3000,
    longGapProbability: 0.2,
    longGapMinMs: 5000,
    longGapMaxMs: 10000,
    maxSendPerMinute: 8,
    maxSendPerHour: 60,
    maxMessageChars: 500,
    maxGapMs: 10000,
    gapBaseMs: 800,
    gapPerCharMs: 20,
  },
  // 2026-10-23 用户定：Token 防爆破。鱼群守则管“鱼多不多”，这里管“这次醒来的开销”。
  // 回合形态与成本策略（2026-11-04）
  engine: {
    mode: 'human',            // human = 常驻 agent；machine = 一次唤醒一次请求（AstrBot 式）
    machinePreset: 'qq-chat'  // 机器模式用的预设：文本自动转发、禁止调用发送工具
  },
  cost: {
    peakOffload: true         // 峰时（价格 ×2）把后台任务顺延到谷时
  },
  tokenGuard: {
    enabled: true,
    maxWakesPerDay: 20,          // 单会话每天最多真实唤醒次数（群）
    privateMaxWakesPerDay: 10,   // 私聊单独更紧
    minWakeGapMs: 120000,        // 同一会话两次苏醒至少隔 2 分钟
    directBypassGap: true,        // 被 @/叫到/引用时越过这个最小间隔（每日/花费上限仍生效）
    directBypassDay: true,        // @/叫名字/提问/拍一拍 也不受每日自动唤醒次数限制
    replyCheckFree: true,         // 回复后回访不占每日次数（仍受间隔/限频/花费约束）
    maxOutboundPerTurn: 8,       // 一次醒来最多发 8 条（burst/单发/拍一拍/语音都算）
    maxDailyCostCNY: 8,          // 近 24h 全局花费上限；0 = 不限
    perGroupEnabled: false,      // 每会话额度（按群/按私聊单独计当日花费）
    perGroupDailyCostCNY: 0,     // 每会话每日上限；0 = 不限
  },
  wait: {
    mode: 'model',            // model = 模型在回合里等；bridge = 桥接等（模型说完就散）
    defaultMs: 30000,
    minMs: 5000,
    maxMs: 600000,
    defaultQuietMs: 8000,
    minQuietAfterNewMs: 10000,  // 收到新消息后至少再等这么久（默认 10 秒），防止抢话
    maxBatchMessages: 20,        // 单次 wait 最多交付多少条；群聊积压时不整段倒给模型
    maxBatchChars: 4000          // 单次 wait 交付正文的软上限（超出折叠旧消息）
  },
  // 图片能力：auto=查 DSH 模型目录；true/false=操作者强制。
  // 非多模态模型设为 false 后，媒体工具只回文字标签，不再把 image block 交给 ACP。
  voice: {
    enabled: false,
    dir: 'audio',
    maxSeconds: 300,
    maxBytes: 20 * 1024 * 1024,
    maxPerMinute: 2,
    maxPerHour: 10,
    allowAbsolutePath: false,
    // 音量：默认倍数（1 = 原样）+ 智能音量档位 + ffmpeg 位置（空 = 走 PATH）。
    // SnowLuma 的 record 段没有增益字段，所以音量必须在本地先调好再发。
    defaultVolume: 1,
    loudness: 'normal',
    ffmpegPath: '',
    autoReadback: true
  },
  vision: { imageInput: 'auto' },
  proactive: {
    enabled: true,
    checkIntervalMinMs: 30 * 60 * 1000,
    checkIntervalMaxMs: 90 * 60 * 1000,
    idleThresholdMs: 15 * 60 * 1000,
    probability: 0.3
  },
  feedback: {
    maxLength: 500,
    notifyOwnerOnError: false
  },
  context: {
    recentLimit: 100,
    unreadLimit: 30,
    contextWindow: 20,
    inlineWakeMessages: true,
    wakeMessageLimit: 12,
    wakeRecentLimit: 4,
    wakeMaxChars: 6000,
    // 唤醒快照从"最近"往回取：更早的未读折叠成一条计数（见 docs/PITFALLS.md）。
    // false = 恢复旧行为（从最早未读开始塞，积压时会先回老消息）。
    wakeFoldOld: true,
  },
  // 图片/表情（含动图）的数量与体积上限。QQ 的动图表情常见 1~4MB，
  // 旧的 4MB 单条总上限会误伤；这里默认 8MB，仍受 DSH 的 20MB/64MP 限制约束。
  media: {
    maxBytes: 8 * 1024 * 1024,
    maxPixels: 64_000_000,
    maxCount: 5
  }
};

const numberRanges: Readonly<Partial<Record<string, readonly [min: number, max?: number, round?: boolean]>>> = {
  autoReplyCheckMs: [1000],
  'send.longGapProbability': [0, 1, false],
  'tokenGuard.maxDailyCostCNY': [0, Infinity, false],
  'tokenGuard.perGroupDailyCostCNY': [0, Infinity, false],
  'proactive.probability': [0, 1, false],
  'feedback.maxLength': [1],
  'context.recentLimit': [1],
  'context.unreadLimit': [1],
  'context.contextWindow': [1],
  'context.wakeMessageLimit': [1, 100],
  'context.wakeRecentLimit': [0, 20],
  'context.wakeMaxChars': [500, 20000],
  initialPromptMaxChars: [100, 8000],
  'voice.defaultVolume': [0, Infinity, false],
};

function isConfigRecord(value: unknown): value is ConfigRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asObject(value: unknown): ConfigRecord {
  return isConfigRecord(value) ? value : {};
}

function numericValue(value: unknown): number {
  return typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
}

function normalizeField(value: unknown, fallback: ConfigScalar, key: string): ConfigScalar {
  if (typeof fallback === 'boolean') return typeof value === 'boolean' ? value : fallback;
  if (typeof fallback === 'string') return typeof value === 'string' ? value : fallback;
  const number = numericValue(value);
  if (!Number.isFinite(number) || (key === 'initialPromptMaxChars' && number <= 0)) return fallback;
  const [min = 0, max = Infinity, round = true] = numberRanges[key] ?? [];
  return Math.min(max, Math.max(min, round ? Math.round(number) : number));
}

function normalizeFields<T extends Record<string, ConfigScalar>>(
  current: ConfigRecord, patch: ConfigRecord, defaults: T, section = '',
): NormalizedFields<T> & ConfigRecord {
  const result = { ...current, ...patch };
  for (const [key, fallback] of Object.entries(defaults)) {
    const ruleKey = section ? `${section}.${key}` : key;
    result[key] = normalizeField(patch[key], normalizeField(current[key], fallback, ruleKey), ruleKey);
  }
  // Each declared key was assigned a value of the same primitive type as its default.
  return result as NormalizedFields<T> & ConfigRecord;
}

function normalizeSection<T extends ConfigRecord>(normalize: (input: unknown) => T, saved: unknown, update: unknown): T & ConfigRecord {
  const current = asObject(saved);
  const patch = asObject(update);
  const baseline = normalize(current);
  const inputs = { ...current, ...patch };
  for (const [key, value] of Object.entries(baseline)) {
    const candidate = patch[key];
    const valid = typeof value === 'number' ? Number.isFinite(numericValue(candidate)) : typeof candidate === typeof value;
    inputs[key] = valid ? candidate : value;
  }
  return { ...inputs, ...normalize(inputs) };
}

function imageMode(value: unknown): 'auto' | 'true' | 'false' | undefined {
  const mode = String(value ?? '').toLowerCase();
  return mode === 'auto' || mode === 'true' || mode === 'false' ? mode : undefined;
}

export function projectSocialV2Config(input: unknown): ConfigRecord {
  const source = asObject(input);
  const pick = (record: ConfigRecord, keys: string[]) =>
    Object.fromEntries(keys.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
  const config = pick(source, [
    ...Object.keys(SOCIAL_V2_FIELDS), ...Object.keys(SOCIAL_V2_SECTIONS),
    'history', 'closure', 'groupParticipation', 'guard', 'turnGuard', 'snapshot', 'toolProfile',
  ]);
  if (Object.hasOwn(config, 'tools')) config.tools = pick(asObject(source.tools), Object.keys(SOCIAL_V2_SECTIONS.tools));
  if (Object.hasOwn(config, 'send')) config.send = pick(asObject(source.send), Object.keys(SOCIAL_V2_SECTIONS.send));
  return config;
}

export function normalizeSocialV2Config(saved: unknown, update?: unknown) {
  const current = projectSocialV2Config(saved);
  const patch = projectSocialV2Config(update);
  function section<K extends keyof typeof SOCIAL_V2_SECTIONS>(name: K) {
    return normalizeFields(asObject(current[name]), asObject(patch[name]), SOCIAL_V2_SECTIONS[name], name);
  }
  const savedVision = asObject(current.vision);
  const visionPatch = asObject(patch.vision);
  return {
    ...normalizeFields(current, patch, SOCIAL_V2_FIELDS),
    tools: section('tools'),
    wake: section('wake'),
    send: section('send'),
    engine: section('engine'),
    cost: section('cost'),
    tokenGuard: section('tokenGuard'),
    wait: section('wait'),
    voice: section('voice'),
    vision: {
      ...section('vision'),
      imageInput: imageMode(visionPatch.imageInput) ?? imageMode(savedVision.imageInput) ?? 'auto',
      caption: normalizeSection(normalizeCaptionConfig, savedVision.caption, visionPatch.caption),
    },
    proactive: section('proactive'),
    feedback: section('feedback'),
    context: section('context'),
    media: section('media'),
    history: normalizeSection(normalizeHistoryConfig, current.history, patch.history),
    closure: normalizeSection(normalizeClosureConfig, current.closure, patch.closure),
  };
}

export type SocialV2Config = ReturnType<typeof normalizeSocialV2Config>;

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  discoverLaunchToken?: () => string;
  log?: (message: string) => void;
}

// Keep the legacy shallow-merge semantics. Callers still handle values from these sections.
function legacySection<T extends ConfigRecord>(defaults: T, value: unknown): Record<keyof T, unknown> & ConfigRecord {
  const properties: object = Object(value);
  return { ...defaults, ...properties };
}

export function loadConfig(filePath: string, {
  env = process.env, discoverLaunchToken = discoverDshLaunchToken, log = () => {},
}: LoadConfigOptions = {}) {
  const file = readConfigObject(filePath);
  const allow = asObject(file.allow);
  const deny = asObject(file.deny);
  const cfg = {
    dsh: legacySection({
      baseUrl: 'http://127.0.0.1:3080',
      provider: 'deepseek-official',
      // 多模态模型：DeepSeek-V41-Flash（DSH 模型目录里 inputModalities 含 image）。
      // 旧默认 deepseek-v4-flash-vision-exp 已被取代；config.json 未配置时用此兜底。
      model: 'deepseek-flash',
      reasoningEffort: REASONING_EFFORT_DEFAULT,
      // 跟随 DSH 的默认模型（session.modelCatalog.default，也就是 agentDefaultModel 的当前值）。
      // 开着的话 QQ 聊天 / QQ 黑话学习都用这份默认；关掉则用下面的 provider/model 写死。
      followDefaultModel: true,
      // 兼容新版 DSH 的 API 鉴权：如果 DSH 升级后要求非浏览器客户端带 token，
      // 在这里配置 token；默认走 Authorization: Bearer <token>。
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      // 是否允许把 DSH launch token 发往非回环地址（默认 false：那是进程启动凭据）
      allowRemote: false,
    }, file.dsh),
    snowluma: legacySection({ wsUrl: 'ws://127.0.0.1:3001', accessToken: '' }, file.snowluma),
    // 空 => 每个会话在 state/agents/<key> 下建独立工作目录
    sessionCwd: file.sessionCwd ?? '',
    agentPreset: file.agentPreset ?? 'qq-chat',
    workspaceTitle: file.workspaceTitle ?? 'QQ 聊天',
    ownerQQ: normalizeOwnerQQ(file.ownerQQ),
    // 管理员身份的投影：由合体插件在保存时写入；
    // 旧配置没有这一段时 adminFromQqConfig 会回退到 ownerQQ。
    admin: isConfigRecord(file.admin)
      ? Object.fromEntries(Object.entries(file.admin).filter(([key]) => key === 'qq' || key === 'displayName'))
      : null,
    allow: {
      private: normalizeIdList(allow.private ?? allow.privates),
      groups: normalizeIdList(allow.groups ?? allow.group)
    },
    deny: {
      // 人的黑名单（2026-10-23）：无论私聊还是哪个群，这个 QQ 号发来的消息一律不响应。
      // 与 private / groups 的区别：那两条按「会话」拦（会话本身进不来），这条按「人」拦
      // （会话仍在白名单里，只是这个人不触发、不进上下文）。见 senderBlocked()。
      users: [...new Set(normalizeIdList(deny.users ?? deny.people ?? deny.persons))],
      private: normalizeIdList(deny.private ?? deny.privates),
      groups: normalizeIdList(deny.groups ?? deny.group)
    },
    // 私聊/群聊均未配置白名单时是否放行所有（true 时启动会打警告）
    allowAllWhenEmpty: file.allowAllWhenEmpty === true,
    ackMessage: file.ackMessage ?? '🤔 收到，正在思考…',
    sendDelayMs: file.sendDelayMs ?? 300,
    questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
    consolePort: file.consolePort ?? 3100,
    consoleToken: file.consoleToken ?? '',
    // 价目表覆盖项（可选）。留空即用 src/model-prices.js 的官方默认价。
    pricing: file.pricing ?? null,
    security: legacySection({
      interceptNotify: true,
    }, file.security),
    // QQ 群「鱼群保护」：多个同类 bot 同群时避免集体刷屏（设置页可关）。
    fishGuard: normalizeQqFishGuard(file.fishGuard),
    slang: legacySection({
      enabled: true,
      extractMinMessages: 10,
      extractCooldownMs: 5 * 60 * 1000,
      inferenceThresholds: [2, 4, 8],
      injectMax: 8,
      learnerPreset: 'qq-chat',
      workspaceTitle: 'QQ 黑话学习',
      autoResearch: true,
    }, file.slang),
    // 「这条消息是在叫我」的关键词（记忆卡入库与指向判定共用；旧一代社交引擎已删）
    mustReplyKeywords: Array.isArray(file.mustReplyKeywords)
      ? file.mustReplyKeywords.map((v: unknown) => String(v))
      : ['deepseek', '小鲸鱼', '大肥鱼', '鲸鱼', 'd指导', '在吗'],
    socialV2: normalizeSocialV2Config(file.socialV2),
  };

  // DSH 0.1.7 起 launch token 是**每进程现生成的 32 字节随机数，只存在内存里**，
  // 不落盘、不可推导；只有启动器把 `dsh web` 的 stdout 重定向到文件时才能从日志读到。
  // 所以这里发现的 token 只是兜底，主路径是客户端用 ~/.dsh 里持久化的签名密钥
  // 离线铸造会话 Cookie（见 dsh-client 的 mintBrowserSessionCookie）。
  // authTokenExplicit 记录「token 是用户填的还是这里猜的」，客户端据此排优先级。
  const authTokenExplicit = Boolean(cfg.dsh.authToken);
  const authToken = cfg.dsh.authToken || discoverLaunchToken();

  // 思考强度可能被手工改成非法值（config.json 是用户可编辑的）。DeepSeek 适配器对非法值
  // 会硬拒绝，若直接透传会让每个会话的 selectModel 每次都失败；这里统一规范化并告警。
  let reasoningEffort: ReasoningEffort = REASONING_EFFORT_DEFAULT;
  try {
    reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
  } catch {
    log("config.json 的 dsh.reasoningEffort 非法，已回退至 " + REASONING_EFFORT_DEFAULT);
  }

  // 人格卡注入上限（字符）。历史硬编码 6000，现在可配：每条约 4~6k token 的成本护栏。
  const persona = asObject(file.persona);
  const limit = applyPersonaInjectLimit(persona.maxInjectChars ?? PERSONA_INJECT_MAX_CHARS_DEFAULT);
  if (persona.maxInjectChars != null && limit !== persona.maxInjectChars) {
    log("人格注入上限已按范围校正为 " + limit + " 字符（允许 1000~20000）");
  }
  // 每天定时问候（config.json → greetings.morning）
  const greetings = asObject(file.greetings);
  const morning = asObject(greetings.morning);
  const uin = normalizeIdList([morning.uin])[0];

  // 目的机制（2026-10-24 用户要求）：从近期 QQ 记忆里提炼「目的」，
  // 定期主动私聊主人，分享所想（🧀）或提出索取。默认开，但受安静时段/每日上限/token 额度约束。
  const purpose = normalizePurposeConfig(file.purpose, { ownerQQ: cfg.ownerQQ });

  // DSH 每次重启可能换 Web 端口（GUI URL 是动态的）。DSH 启动的子进程会带
  // DSH_WEB_URL；优先用它，避免桥接还指着上一次的端口。手动从 Explorer 启动时
  // 没有这个环境变量，就回退 config.json。
  const dshWebUrl = String(env.DSH_WEB_URL ?? '').trim();
  return {
    ...cfg,
    dsh: { ...cfg.dsh, baseUrl: dshWebUrl || cfg.dsh.baseUrl, reasoningEffort, authToken, authTokenExplicit },
    persona: { ...persona, maxInjectChars: limit },
    greetings: {
      enabled: greetings.enabled !== false && Boolean(uin),
      morning: uin ? { time: String(morning.time ?? '08:00'), uin, name: String(morning.name ?? '').trim().slice(0, 40) } : null,
    },
    purpose,
  };
}

export type BridgeConfig = ReturnType<typeof loadConfig>;
