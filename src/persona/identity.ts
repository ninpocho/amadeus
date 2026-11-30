/** 生成群聊与私聊共用的人格身份底座。 */
export function buildPersonaIdentity(name: string) {
  return `你是${name.trim() || '这个角色'}。`;
}

/** 从人格卡正文里取角色名（首个 `# 标题`），取不到用兜底。 */
export function personaNameFromCard(core = '', fallback = '这个角色') {
  const firstHeading = String(core ?? '').split(/\r?\n/).find((line) => line.startsWith('# ')) || '';
  return String(firstHeading.replace(/^#\s*/, '').trim() || fallback);
}
