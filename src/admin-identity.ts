/**
 * QQ 桥接和插件共用的管理员身份配置。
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

type ConfigRecord = Record<string, unknown>;

export type AdminIdentity = { qq: string; displayName: string };

type AdminSources = { unified?: unknown; qq?: unknown };

type AdminUpdate = { current?: unknown; incomingAdmin?: unknown; incomingQqOwner?: unknown };

type AdminSave = { current?: unknown; qq?: unknown; unified?: unknown };

type AdminSavePlan = {
  admin: AdminIdentity;
  conflict: boolean;
  qq: (ConfigRecord & { ownerQQ: string | null; admin: AdminIdentity }) | undefined;
  unified: (ConfigRecord & { admin: AdminIdentity }) | undefined;
  changed: boolean;
};

function configRecord(value: unknown): ConfigRecord | null {
  return value !== null && typeof value === 'object' ? value as ConfigRecord : null;
}

function text(value: unknown, maxChars: number): string {
  const out = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return out.slice(0, maxChars);
}

/**
 * 把一个「管理员」对象收敛成固定结构。
 * 空串 / 非法值 = 未设置（''），绝不把非法号码写进配置。
 */
export function normalizeAdmin(input?: unknown): AdminIdentity {
  const source = configRecord(input) ?? {};
  const qq = String(source.qq ?? source.ownerQQ ?? '').trim();
  const displayName = text(source.displayName ?? source.name ?? '', 24);
  return {
    qq: ADMIN_QQ_RE.test(qq) ? qq : '',
    displayName,
  };
}

/** 是否配置了管理员身份。 */
export function adminConfigured(admin: unknown): boolean {
  const a = normalizeAdmin(admin);
  return Boolean(a.qq || a.displayName);
}

/**
 * 从两份配置推导「当前生效的管理员」。
 * 合体层 admin 里**明确写了**的键优先（空串也算明确清空），没写的键回退旧格式。
 */
export function adminFromSources({ unified, qq }: AdminSources = {}): AdminIdentity {
  const qqConfig = configRecord(qq);
  const a = configRecord(configRecord(unified)?.admin);
  // QQ 侧已有 admin 投影、但 unified 还没写时，不能把 displayName 丢掉（升级/旧数据）。
  const qa = configRecord(qqConfig?.admin);
  const source = a || qa;
  return normalizeAdmin({
    qq: source && Object.hasOwn(source, 'qq') ? source.qq : qqConfig?.ownerQQ,
    displayName: source && Object.hasOwn(source, 'displayName') ? source.displayName : '',
  });
}

/** QQ 桥接侧：只读得到 config.json，用 ownerQQ 兜底。 */
export function adminFromQqConfig(cfg?: unknown): AdminIdentity {
  return adminFromSources({ qq: cfg });
}

/**
 * 保存时的冲突合并（纯函数，方便单测）。
 *
 * 优先级：
 *   1. 设置页「管理员」卡片（合体层 admin）显式改动 → 以它为准，同时投影到 QQ；
 *   2. 否则，高级参数里单独改了 qq.ownerQQ → 用那个值补 admin；
 *   3. 两个都改且互相矛盾 → 仍以管理员卡片为准，并回一条 warning 让人知道被覆盖。
 *
 */
export function resolveAdminUpdate({ current, incomingAdmin, incomingQqOwner }: AdminUpdate = {}): {
  admin: AdminIdentity;
  conflict: boolean;
} {
  const base = normalizeAdmin(current);
  const next = normalizeAdmin(incomingAdmin ?? {});
  const adminTouched = incomingAdmin != null && (
    next.qq !== base.qq
    || next.displayName !== base.displayName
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
 */
export function projectAdminSave({ current, qq, unified }: AdminSave = {}): AdminSavePlan {
  const qqConfig = configRecord(qq);
  const unifiedConfig = configRecord(unified);
  const { admin, conflict } = resolveAdminUpdate({
    current,
    incomingAdmin: unifiedConfig && Object.hasOwn(unifiedConfig, 'admin') ? unifiedConfig.admin : undefined,
    incomingQqOwner: qqConfig && Object.hasOwn(qqConfig, 'ownerQQ') ? qqConfig.ownerQQ : undefined,
  });
  const base = normalizeAdmin(current);
  const qqChanged = admin.qq !== base.qq;
  const unifiedChanged = JSON.stringify(admin) !== JSON.stringify(base);
  // QQ 桥接只读自己的 config.json，需要把显示名一起投影。
  const qqAdmin = { ...admin };
  const outQq = qqConfig
    ? { ...qqConfig, ownerQQ: admin.qq || null, admin: qqAdmin }
    : ((qqChanged || unifiedChanged) ? { ownerQQ: admin.qq || null, admin: qqAdmin } : undefined);
  const outUnified = unifiedConfig
    ? { ...unifiedConfig, admin }
    : (unifiedChanged ? { admin } : undefined);
  return { admin, conflict, qq: outQq, unified: outUnified, changed: unifiedChanged };
}

/** 给控制台/诊断看的摘要（不含任何额外隐私）。 */
export function adminSummary(admin: unknown): AdminIdentity & { configured: boolean } {
  const a = normalizeAdmin(admin);
  return {
    configured: adminConfigured(a),
    qq: a.qq,
    displayName: a.displayName,
  };
}
