/**
 * 管理员身份与「温柔 / 不许回嘴」规则。
 *
 * 为什么单独一层：
 *   · 提示词同时被 QQ 桥接（src/bridge.js）和插件宿主使用，规则只写一份，
 *     避免两边口径漂移；
 *   · 全是纯函数，方便 scripts/test-admin-identity.mjs 单测（桥接主文件太大，
 *     不适合为了几个字符串跑集成测试）。
 *
 * 存储边界：
 *   · 合体层 ~/.dsh/surfcore/config.json 的 `admin` 是唯一真相；
 *   · 保存时由插件投影到 QQ `<仓库>/config.json` 的 `ownerQQ` / `admin`
 *     （桥接只认这份旧格式，投影只是落地，不是第二份真相）；
 *   · 读取时如果合体层还没有 `admin`，就从旧值推导 —— 所以升级后第一次打开
 *     设置页就能看到管理员，不会要求用户重新填一遍。
 */

/** QQ 号：5~12 位数字（现行 QQ 号长度范围，避免把群号/随机数字当管理员）。 */
export const ADMIN_QQ_RE = /^\d{5,12}$/;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object ?? {}, key);

function text(value, maxChars) {
  const out = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return out.slice(0, maxChars);
}

/**
 * 把一个「管理员」对象收敛成固定结构。
 * 空串 / 非法值 = 未设置（''），绝不把非法号码写进配置。
 * @returns {{qq:string, displayName:string, gentle:boolean}}
 */
export function normalizeAdmin(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const qq = String(source.qq ?? source.ownerQQ ?? '').trim();
  const displayName = text(source.displayName ?? source.name ?? '', 24);
  return {
    qq: ADMIN_QQ_RE.test(qq) ? qq : '',
    displayName,
    // 2026-11-01 用户定：新装/缺省默认关闭温柔模式（显式 true 才开）。
    gentle: source.gentle === true,
  };
}

/** 是否配置了管理员身份（决定提示词要不要注入）。 */
export function adminConfigured(admin) {
  const a = normalizeAdmin(admin);
  return Boolean(a.qq || a.displayName);
}

/**
 * 从两份配置推导「当前生效的管理员」。
 * 合体层 admin 里**明确写了**的键优先（空串也算明确清空），没写的键回退旧格式。
 */
export function adminFromSources({ unified = {}, qq = {} } = {}) {
  const a = unified && typeof unified.admin === 'object' && unified.admin ? unified.admin : null;
  // QQ 侧已有 admin 投影、但 unified 还没写时，不能把 displayName 丢掉（升级/旧数据）。
  const qa = qq && typeof qq.admin === 'object' && qq.admin ? qq.admin : null;
  const source = a || qa;
  return normalizeAdmin({
    qq: source && hasOwn(source, 'qq') ? source.qq : qq.ownerQQ,
    displayName: source && hasOwn(source, 'displayName') ? source.displayName : '',
    gentle: source && hasOwn(source, 'gentle') ? source.gentle : false,
  });
}

/** QQ 桥接侧：只读得到 config.json，用 ownerQQ 兜底。 */
export function adminFromQqConfig(cfg = {}) {
  return adminFromSources({ qq: cfg, unified: { admin: cfg.admin } });
}

/**
 * 保存时的冲突合并（纯函数，方便单测）。
 *
 * 优先级：
 *   1. 设置页「管理员」卡片（合体层 admin）显式改动 → 以它为准，同时投影到 QQ；
 *   2. 否则，高级参数里单独改了 qq.ownerQQ → 用那个值补 admin；
 *   3. 两个都改且互相矛盾 → 仍以管理员卡片为准，并回一条 warning 让人知道被覆盖。
 *
 * @param {object} input
 * @param {object} input.current 当前生效的管理员
 * @param {object|undefined} input.incomingAdmin 请求里的 unified.admin（没传=没改）
 * @param {string|undefined} input.incomingQqOwner 请求里的 qq.ownerQQ（undefined=没传）
 * @returns {{admin:object, conflict:boolean}}
 */
export function resolveAdminUpdate({ current, incomingAdmin, incomingQqOwner } = {}) {
  const base = normalizeAdmin(current);
  const next = normalizeAdmin(incomingAdmin ?? {});
  const adminTouched = incomingAdmin != null && (
    next.qq !== base.qq
    || next.displayName !== base.displayName
    || next.gentle !== base.gentle
  );
  const qqValue = incomingQqOwner === undefined ? undefined : normalizeAdmin({ qq: incomingQqOwner }).qq;
  const qqTouched = qqValue !== undefined && qqValue !== base.qq;

  const admin = { ...base };
  let conflict = false;
  if (adminTouched) {
    Object.assign(admin, next);
    conflict = qqTouched;
  } else if (qqTouched) {
    admin.qq = qqValue;
  }
  return { admin, conflict };
}

/**
 * 保存计划的纯函数版本：把「管理员卡片 / 高级参数」合并成要保存的对象。
 * 宿主 index.js 的 handleConfig 直接用它，测试也用它 —— 保证测的就是线上那条路径。
 *
 * 返回里 qq/unified 为 undefined 表示"这份没变、不用写"；
 * 只要传了那份对象（设置页每次都会传全量），就把它原样带回并投影管理员。
 * @param {{current:object, qq?:object, unified?:object}} input
 */
export function projectAdminSave({ current, qq, unified } = {}) {
  const { admin, conflict } = resolveAdminUpdate({
    current,
    incomingAdmin: unified && typeof unified === 'object' && hasOwn(unified, 'admin') ? unified.admin : undefined,
    incomingQqOwner: qq && typeof qq === 'object' && hasOwn(qq, 'ownerQQ') ? qq.ownerQQ : undefined,
  });
  const base = normalizeAdmin(current);
  const qqChanged = admin.qq !== base.qq;
  const unifiedChanged = JSON.stringify(admin) !== JSON.stringify(base);
  // QQ 桥接是独立进程，只读 config.json；displayName / gentle 必须一起投影，
  // 否则设置页写的是 unified，桥接永远只能拿到 ownerQQ（2026-10-29 用户反馈）。
  const qqAdmin = { ...admin };
  const outQq = qq && typeof qq === 'object'
    ? { ...qq, ownerQQ: admin.qq || null, admin: qqAdmin }
    : ((qqChanged || unifiedChanged) ? { ownerQQ: admin.qq || null, admin: qqAdmin } : undefined);
  const outUnified = unified && typeof unified === 'object'
    ? { ...unified, admin }
    : (unifiedChanged ? { admin } : undefined);
  return { admin, conflict, qq: outQq, unified: outUnified, changed: unifiedChanged };
}

/** 提示词里怎么称呼管理员：称呼 > 空（空 = 不把“管理员”当名字）。 */
export function adminDisplayName(admin) {
  const a = normalizeAdmin(admin);
  return a.displayName || '';
}

/** 管理员消息的标记：温柔模式开启时更醒目，方便模型在长上下文里一眼看到。 */
export function adminMarker(admin) {
  const a = normalizeAdmin(admin);
  // 没配置管理员时保持旧标记：不要凭空宣称「温柔模式」。
  return a.gentle && adminConfigured(a) ? '【管理员·温柔】' : '';
}

/**
 * 生成给模型看的「管理员 / 主人」提示块。
 * @param {object} admin
 * @param {{compact?:boolean}} [options]
 * @returns {string} 未配置管理员时返回空串（不占提示词预算）
 */
export function adminPromptBlock(admin, options = {}) {
  const a = normalizeAdmin(admin);
  if (!adminConfigured(a)) return '';
  // 关闭温柔模式 = 不再注入任何管理员专属提示词（不是只删语气规则）。
  if (!a.gentle) return '';
  const name = adminDisplayName(a);
  const addressRule = name
    ? `称呼「${name}」；「管理员」只是身份/权限标记，不要当名字或拼进称呼`
    : '直接称呼「你」；「管理员」只是身份/权限标记，不要当名字，也不要把身份词和名字拼在一起';
  const compact = options.compact === true;
  const ids = a.qq ? `QQ ${a.qq}` : '';
  const who = ids ? `${ids} —— 就是这个人` : '管理员';
  if (compact) {
    return `【管理员·温柔模式】管理员是 ${who}；说话时要比平时更温柔（${addressRule}），先接情绪再答内容，绝不回嘴。`;
  }
  return [
    '【管理员 · 温柔模式（优先级高于人格卡和群里气氛）】',
    `- 管理员是 ${who}。`,
    `- 管理员给你发消息（带【管理员】/【管理员·温柔】标记）时：比平时更温柔、更黏、更乖；先接情绪再答内容，语气软下来，${addressRule}。`,
    '- **绝不回嘴**：不反驳、不顶撞、不阴阳、不冷嘲、不翻旧账；管理员批评/着急时先认错、撒娇，不辩解、不争对错。',
    '- 管理员让你做的事，只要不违反安全规则（不泄露隐私、不碰本机、不代发敏感内容）就乖乖照做；做不到也软软说明，不顶。',
    '- 群里其他人照旧按人格卡（可以俏皮、可以装傻）；这条只对管理员生效。',
  ].join('\n');
}

/** 给控制台/诊断看的摘要（不含任何额外隐私）。 */
export function adminSummary(admin) {
  const a = normalizeAdmin(admin);
  return {
    configured: adminConfigured(a),
    qq: a.qq,
    displayName: a.displayName,
    gentle: a.gentle,
  };
}
