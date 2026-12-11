/**
 * The site's one call: POST /public/demo-requests (apps/api/src/public/).
 *
 * The API answers 202 for every request it does not reject as malformed —
 * including the ones its abuse rules drop — so the page cannot, and does not
 * try to, tell them apart. 400 means a field needs fixing; anything else is
 * "try again later".
 */
import type { DemoRequestBody } from '@erp/contracts/public';

export class DemoRequestError extends Error {
  constructor(
    readonly kind: 'invalid' | 'unavailable' | 'offline',
    message: string,
  ) {
    super(message);
    this.name = 'DemoRequestError';
  }
}

export async function submitDemoRequest(
  endpoint: string,
  body: DemoRequestBody,
  fetchFn: typeof fetch = (...a) => fetch(...a),
): Promise<void> {
  let res: Response;
  try {
    res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch {
    throw new DemoRequestError('offline', 'You seem to be offline. Your details are still here — send again when you are connected.');
  }
  if (res.status === 202) return;
  if (res.status === 400) throw new DemoRequestError('invalid', 'Some details are missing or not quite right. Please check them and send again.');
  throw new DemoRequestError('unavailable', 'We could not take your request just now. Please try again in a few minutes.');
}
