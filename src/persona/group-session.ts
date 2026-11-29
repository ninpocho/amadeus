export const GROUP_PERSONA_SECTION = 'surfcore:qq-group-persona';
export const GROUP_PERSONA_HEALTH_PATH = '/dsh-surfcore/health';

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

export function groupPersonaBinding(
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
  const group = /^group:(\d+)$/.exec(key);
  if (!group || !groupAllowed(String(Number(group[1])), config)) return undefined;

  const fingerprint = policy[key];
  if (typeof fingerprint !== 'string') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(fingerprint); } catch { return undefined; }
  if (!Array.isArray(parsed) || parsed[0] !== 'group' || !parsed[1] || parsed[1] !== groupPresetName(config)) return undefined;
  if (preset !== undefined && preset !== parsed[1]) return undefined;

  return { key, enabled: record(data?.groupPersonaSessions)?.[key] === sessionId };
}

export async function probeGroupPersona(
  baseUrl: string,
  sessionId: string,
  key: string,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response>,
): Promise<{ enabled: boolean } | undefined> {
  const url = new URL(GROUP_PERSONA_HEALTH_PATH, baseUrl);
  url.searchParams.set('groupPersonaSession', sessionId);
  try {
    const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(1500) });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const body = record(await response.json());
    if (body?.groupPersonaSection === GROUP_PERSONA_SECTION && body.groupPersonaKey === key
      && typeof body.groupPersonaEnabled === 'boolean') return { enabled: body.groupPersonaEnabled };
  } catch {
    return undefined;
  }
}
