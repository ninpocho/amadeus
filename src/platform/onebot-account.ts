import { validId, type Config } from '../config.js';
import { isRecord } from '../record.js';

export async function getOneBotAccount(gateway: Config['snow'], cancellation?: AbortSignal): Promise<string | undefined> {
  try {
    const timeout = AbortSignal.timeout(3_000);
    const response = await fetch(gateway.httpUrl.replace(/\/+$/, '') + '/get_login_info', {
      redirect: 'error',
      signal: cancellation ? AbortSignal.any([cancellation, timeout]) : timeout,
      headers: gateway.accessToken ? {authorization: 'Bearer ' + gateway.accessToken} : {},
    });
    const payload: unknown = await response.json();
    if (response.ok && isRecord(payload) && payload.status === 'ok' && payload.retcode === 0 &&
        isRecord(payload.data) && validId(payload.data.user_id)) {
      return String(payload.data.user_id);
    }
  } catch {
    return undefined;
  }
}
