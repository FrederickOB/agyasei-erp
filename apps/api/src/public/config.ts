/**
 * The public plane's configuration (PR F): the marketing site's demo form.
 *
 *   MARKETING_ORIGIN        the marketing site's origin (no path). Unset → the
 *                           route does not exist (404). The only browser
 *                           origin allowed to call /public/*.
 *   DEMO_REQUEST_IP_PEPPER  secret HMAC key for the address hash, ≥ 32
 *                           characters. Required in production when
 *                           MARKETING_ORIGIN is set; a dev default otherwise.
 */
import type { PublicLeadsOptions } from './demo-requests.js';

type Env = Readonly<Record<string, string | undefined>>;

const DEV_PEPPER = 'dev-only-demo-request-pepper-not-secret-000';

export function publicLeadsFromEnv(env: Env): Omit<PublicLeadsOptions, 'onEvent'> | undefined {
  const raw = env['MARKETING_ORIGIN']?.trim();
  if (!raw) return undefined;
  const prod = env['NODE_ENV'] === 'production';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('MARKETING_ORIGIN is not an absolute URL');
  }
  if (u.pathname !== '/' || u.search || u.hash) throw new Error('MARKETING_ORIGIN must be an origin (no path)');
  if (prod && u.protocol !== 'https:') throw new Error('MARKETING_ORIGIN must be https in production');
  const pepper = env['DEMO_REQUEST_IP_PEPPER'] ?? (prod ? undefined : DEV_PEPPER);
  if (!pepper || pepper.length < 32) {
    throw new Error('DEMO_REQUEST_IP_PEPPER (at least 32 characters) is required when MARKETING_ORIGIN is set');
  }
  if (prod && pepper === DEV_PEPPER) throw new Error('DEMO_REQUEST_IP_PEPPER is the dev default');
  return { marketingOrigin: u.origin, ipPepper: pepper };
}
