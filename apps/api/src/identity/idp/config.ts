/**
 * The IdP admin client from the environment.
 *
 *   IDP_PROVIDER               zitadel | fake | (unset: no admin client — users
 *                              are linked by pasting a subject, as before)
 *   ZITADEL_API_URL            optional; defaults to OIDC_ISSUER
 *   OIDC_SUBJECT_ISSUER        optional; the namespace subjects are recorded
 *                              under (see identity/config.ts)
 *   ZITADEL_ORG_ID             organisation people are created in (required)
 *   ZITADEL_SERVICE_PAT        personal access token of the service user, OR
 *   ZITADEL_SERVICE_KEY_JSON   its key file (JSON: keyId, key, userId)
 *   PRODUCT_NAME               the name in invitation emails (decision D3)
 *
 * Fails CLOSED: with IDP_PROVIDER=zitadel a missing variable refuses to start,
 * and IDP_PROVIDER=fake refuses to start in production. Error messages name
 * variables, never values.
 */
import { createFakeIdp } from './fake.js';
import type { IdpAdminClient } from './types.js';
import { createZitadelIdp, type ZitadelCredential } from './zitadel.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Decision D3: one constant until the product is named. */
export const DEFAULT_PRODUCT_NAME = '[PRODUCT_NAME]';

export function idpFromEnv(env: Env, opts: { fetchFn?: typeof fetch } = {}): IdpAdminClient | undefined {
  const provider = env['IDP_PROVIDER']?.trim();
  const prod = env['NODE_ENV'] === 'production';
  if (!provider) return undefined;

  if (provider === 'fake') {
    if (prod) throw new Error('IDP_PROVIDER=fake is refused when NODE_ENV=production');
    return createFakeIdp(env['OIDC_SUBJECT_ISSUER'] ?? env['OIDC_ISSUER'] ?? 'https://idp.fake.test');
  }
  if (provider !== 'zitadel') throw new Error('IDP_PROVIDER must be "zitadel" or "fake"');

  const issuer = env['OIDC_ISSUER'];
  if (!issuer) throw new Error('IDP_PROVIDER=zitadel needs OIDC_ISSUER');
  const orgId = env['ZITADEL_ORG_ID'];
  if (!orgId) throw new Error('IDP_PROVIDER=zitadel needs ZITADEL_ORG_ID');

  let credential: ZitadelCredential;
  const pat = env['ZITADEL_SERVICE_PAT'];
  const keyJson = env['ZITADEL_SERVICE_KEY_JSON'];
  if (pat && keyJson) throw new Error('set ZITADEL_SERVICE_PAT or ZITADEL_SERVICE_KEY_JSON, not both');
  if (pat) {
    credential = { kind: 'pat', token: pat };
  } else if (keyJson) {
    let parsed: { keyId?: unknown; key?: unknown; userId?: unknown };
    try {
      parsed = JSON.parse(keyJson) as typeof parsed;
    } catch {
      throw new Error('ZITADEL_SERVICE_KEY_JSON is not valid JSON');
    }
    if (typeof parsed.keyId !== 'string' || typeof parsed.key !== 'string' || typeof parsed.userId !== 'string') {
      throw new Error('ZITADEL_SERVICE_KEY_JSON must carry keyId, key and userId');
    }
    credential = { kind: 'key', keyId: parsed.keyId, userId: parsed.userId, privateKeyPem: parsed.key };
  } else {
    throw new Error('IDP_PROVIDER=zitadel needs ZITADEL_SERVICE_PAT or ZITADEL_SERVICE_KEY_JSON');
  }

  return createZitadelIdp({
    issuer,
    subjectIssuer: env['OIDC_SUBJECT_ISSUER']?.trim() || undefined,
    apiUrl: env['ZITADEL_API_URL'],
    orgId,
    credential,
    applicationName: env['PRODUCT_NAME'] ?? DEFAULT_PRODUCT_NAME,
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
  });
}
