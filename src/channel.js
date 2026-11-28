/**
 * QQ 通道（2026-11-27 用户定）：只有两种，外加"丢弃"。
 *
 *   owner-private  主人私聊  —— 主人权限、文本回复转发到 QQ
 *   group          群聊来源  —— 准入时另查群白名单
 *   drop           其它私聊  —— 静默丢弃，不回任何东西
 *
 * 为什么按 key 推：key 就是消息来源（`private:<qq>` / `group:<id>`），
 * 于是路由是**消息的属性**，不再依赖进程全局模式；HTTP 端点也能从 key 反推通道。
 */

export const CHANNELS = Object.freeze({ OWNER: 'owner-private', GROUP: 'group', DROP: 'drop' });

/**
 * @param {string} key `private:<qq>` 或 `group:<gid>`
 * @param {string|number} ownerQQ
 * @returns {'owner-private'|'group'|'drop'}
 */
export function channelOfKey(key, ownerQQ) {
  const k = String(key ?? '');
  if (k.startsWith('private:')) {
    return k === `private:${String(ownerQQ ?? '')}` ? CHANNELS.OWNER : CHANNELS.DROP;
  }
  if (k.startsWith('group:')) return CHANNELS.GROUP;
  return CHANNELS.DROP;
}
