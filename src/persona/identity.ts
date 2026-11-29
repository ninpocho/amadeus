type PersonaIdentity = { name?: string; owner?: string };

/** 生成群聊与私聊共用的人格身份底座。 */
export function buildPersonaIdentity({ name = '', owner = '' }: PersonaIdentity = {}) {
  const who = String(name ?? '').trim() || '这个角色';
  const master = String(owner ?? '').trim() || '主人';
  return `你是${who}；你的主人是${master}。无论在群里还是私聊，都必须记得这件事。`;
}

/** 从人格卡正文里取角色名（首个 `# 标题`），取不到用兜底。 */
export function personaNameFromCard(core = '', fallback = '这个角色') {
  const firstHeading = String(core ?? '').split(/\r?\n/).find((line) => line.startsWith('# ')) || '';
  return String(firstHeading.replace(/^#\s*/, '').trim() || fallback);
}
