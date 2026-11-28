import type { Attempt } from './onebot-client.js';

export type Delivery = Attempt | { status: 'cancelled'; error: string } | { status: 'unattempted' };

export function auditTextBatch(messages: string[], original: string | undefined, group: boolean,
  liveTokens: Iterable<string | undefined>, redact: (value: string) => string) {
  const joined = messages.join('');
  const content = original ?? messages.join('\n');
  const containsToken = Array.from(liveTokens).some(token => token && (content.includes(token) || joined.includes(token)));
  const safe = messages.map(redact);
  const joinedRedacted = redact(joined);
  const sensitive = containsToken || joinedRedacted !== joined || redact(content) !== content
    || safe.some((value, i) => value !== messages[i]);
  if (containsToken || joinedRedacted !== safe.join('')) safe.fill('********');
  return { safe, sensitive, containsToken, blocked: containsToken || (group && sensitive) };
}

export async function deliverQQBatch(options: {
  count: number; delays: number[]; check: () => void;
  attempt: (index: number) => Promise<Attempt>; sleep: (ms: number) => Promise<void>;
}): Promise<Delivery[]> {
  const { count, delays, check, attempt, sleep } = options;
  const results: Delivery[] = Array.from({ length: count }, () => ({ status: 'unattempted' }));
  for (let i = 0; i < count; i++) {
    if (i && delays[i - 1]) await sleep(delays[i - 1]);
    let first: Attempt | undefined;
    for (let n = 0; n < 2; n++) {
      if (n) await sleep(7000);
      try { check(); } catch (error) {
        results[i] = first?.status === 'unknown' ? first : { status: 'cancelled', error: String(error) };
        return results;
      }
      const result = await attempt(i);
      results[i] = result;
      if (result.status === 'sent') break;
      if (n === 1) {
        if (first?.status === 'unknown') results[i] = first;
        return results;
      }
      first = result;
    }
  }
  return results;
}
