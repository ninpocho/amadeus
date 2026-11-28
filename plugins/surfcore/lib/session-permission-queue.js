/**
 * 会话权限队列（2026-11-27）：桥接把"这个会话要什么 DSH 权限"写进一个 JSON 文件，
 * 插件在 DSH 进程内定时读取并调用宿主服务 permissionPresets.set 落下去。
 *
 * 为什么用文件而不是 HTTP：插件路由挂在 DSH 网关上（/dsh-surfcore/api/*），
 * 未带 DSH 会话凭据一律 401；桥接是独立进程，拿不到那份凭据。文件队列同样只在
 * 本机回环、同一个 DSH_HOME 下，副作用一致，且不需要额外鉴权面。
 *
 * 文件格式：{ "<sessionId>": "danger-full-access" | "workspace-write" }
 * 应用成功（或明确失败）后清空；会话还没注册时保留，下一轮重试。
 */

import fs from 'node:fs';
import path from 'node:path';

const FILE_NAME = 'session-permissions.json';

function queueFile(dshHome) {
  return path.join(dshHome || process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh'), 'surfcore', FILE_NAME);
}

export function readPermissionQueue(dshHome) {
  try {
    const file = queueFile(dshHome);
    if (!fs.existsSync(file)) return {};
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export function writePermissionQueue(entries, dshHome) {
  try {
    const file = queueFile(dshHome);
    if (!entries || !Object.keys(entries).length) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(entries, null, 2));
  } catch {}
}

/**
 * 应用队列里的一条：拿到 session 对象才 set，拿不到返回 false（保留重试）。
 * @param {object} ctx 插件上下文
 * @param {string} sessionId
 * @param {string} preset
 */
export function applyQueuedPermission(ctx, sessionId, preset) {
  try {
    const sessions = ctx?.sessions ?? ctx?.get?.('sessions');
    const presets = ctx?.permissionPresets ?? ctx?.get?.('permissionPresets');
    const session = sessions?.get?.(sessionId);
    if (!session || !presets?.set) return false;
    presets.set(session, preset);
    return true;
  } catch {
    return false;
  }
}
