import { validId, type Config } from '../config.js';
import { isRecord } from '../record.js';
import { failureReason, httpFailure, OperationError } from '../failure.js';

export async function requireOneBotAccount(
  gateway: Config['snow'],
  cancellation?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const operation = 'verify_onebot_account';
  try {
    const timeout = AbortSignal.timeout(3_000);
    const response = await fetchImpl(gateway.httpUrl.replace(/\/+$/, '') + '/get_login_info', {
      redirect: 'error',
      signal: cancellation ? AbortSignal.any([cancellation, timeout]) : timeout,
      headers: gateway.accessToken ? {authorization: 'Bearer ' + gateway.accessToken} : {},
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OperationError(operation, httpFailure(response.status));
    }
    const payload: unknown = await response.json();
    if (isRecord(payload) && payload.status === 'ok' && payload.retcode === 0 &&
        isRecord(payload.data) && validId(payload.data.user_id)) {
      return String(payload.data.user_id);
    }
    throw new OperationError(operation, 'invalid_response');
  } catch (cause) {
    if (cause instanceof OperationError) throw cause;
    throw new OperationError(operation, failureReason(cause, 'network_error'), {cause});
  }
}

export async function getOneBotAccount(gateway: Config['snow'], cancellation?: AbortSignal): Promise<string | undefined> {
  try {
    return await requireOneBotAccount(gateway, cancellation);
  } catch {
    cancellation?.throwIfAborted();
    return undefined;
  }
}
