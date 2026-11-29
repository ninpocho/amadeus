export const QQ_PERSONA_SECTION = 'surfcore:qq-persona';
export const QQ_PERSONA_HEALTH_PATH = '/dsh-surfcore/health';
export const QQ_PERSONA_KEY_HEADER = 'x-surfcore-persona-key';

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.map(id => String(id).trim()).filter(id => /^\d+$/.test(id)) : [];
}

export function groupAllowed(id: string, config: Record<string, unknown>): boolean {
  const deny = record(config.deny);
  if (ids(deny?.groups ?? deny?.group).includes(id)) return false;
  const allow = record(config.allow);
  const groups = ids(allow?.groups ?? allow?.group);
  return groups.length ? groups.includes(id) : config.allowAllWhenEmpty === true;
}

export function groupPresetName(config: Record<string, unknown>): string {
  const social = record(config.socialV2);
  const engine = record(social?.engine);
  if (engine?.mode === 'machine') return String(engine.machinePreset || 'qq-chat').trim();
  const preset = social?.agentPreset === undefined ? 'qq-chat-v2' : social.agentPreset;
  return String(preset || (config.agentPreset ?? 'qq-chat')).trim();
}

export function qqPersonaBinding(
  state: unknown,
  config: Record<string, unknown>,
  sessionId: string,
  preset?: string,
) {
  const data = record(state);
  const sessions = record(data?.sessions);
  const policy = record(data?.sessionPolicies);
  if (!sessions || !policy || !sessionId) return undefined;
  const matches = Object.keys(sessions).filter(key => sessions[key] === sessionId);
  if (matches.length !== 1) return undefined;
  const key = matches[0];
  const fingerprint = policy[key];
  if (typeof fingerprint !== 'string') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(fingerprint); } catch { return undefined; }
  if (!Array.isArray(parsed) || typeof parsed[1] !== 'string') return undefined;
  const group = /^group:(\d+)$/.exec(key);
  if (group) {
    if (!groupAllowed(String(Number(group[1])), config) || parsed[0] !== 'group'
      || !parsed[1] || parsed[1] !== groupPresetName(config)
      || (preset !== undefined && preset !== parsed[1])) return undefined;
    return { key, channel: 'group' as const };
  }
  const owner = Number(String(config.ownerQQ ?? '').trim());
  if (Number.isSafeInteger(owner) && owner > 0 && key === `private:${owner}`
    && parsed[0] === 'owner-private' && !ids(record(config.deny)?.users).includes(String(owner))) {
    return { key, channel: 'owner-private' as const };
  }
  return undefined;
}

export async function probeQqPersona(
  baseUrl: string,
  sessionId: string,
  key: string,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response>,
): Promise<boolean> {
  const url = new URL(QQ_PERSONA_HEALTH_PATH, baseUrl);
  url.searchParams.set('personaSession', sessionId);
  try {
    const response = await fetchImpl(url, {
      headers: { [QQ_PERSONA_KEY_HEADER]: key },
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const body = record(await response.json());
    return body?.personaSection === QQ_PERSONA_SECTION && body.personaReady === true;
  } catch {
    return false;
  }
}
