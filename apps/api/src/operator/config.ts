/**
 * The operator plane from the environment.
 *
 *   OPERATOR_SUBJECTS         comma list of `issuer|sub` — the ONLY way to make
 *                             someone an operator. Empty or unset: the plane
 *                             is off and /operator/* does not exist. The
 *                             issuer is the subject namespace
 *                             (OIDC_SUBJECT_ISSUER ?? OIDC_ISSUER).
 *   OPERATOR_OIDC_CLIENT_ID   the console's own public client at the same IdP.
 *   OPERATOR_WEB_URL          the console's origin; its redirect URI is
 *                             `${OPERATOR_WEB_URL}/callback`, exactly.
 *   PUBLIC_WEB_URL            the PWA's origin — onboarding links point there.
 *
 * With the plane on, production refuses to start unless every one of these is
 * set, the tenant OIDC provider is configured, and the operator database
 * credential (OPERATOR_DATABASE_URL) is present. Messages name variables,
 * never values.
 */
import type { HlcClock } from '@erp/db';
import type { AdminRunner, TenantRunner } from '../db.js';
import type { IdpAdminClient } from '../identity/idp/types.js';
import type { KeyRing } from '../identity/keys.js';
import { createIdTokenVerifier, type IdTokenVerifier, type OidcConfig } from '../identity/oidc.js';
import { createOperatorAuth, parseOperatorSubjects, type OperatorEvent } from './auth.js';
import type { OperatorPlane } from './routes.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface OperatorEnvDeps {
  readonly issuer: string;
  readonly signing: KeyRing;
  readonly oidcConfig: OidcConfig | undefined;
  readonly admin: AdminRunner | undefined;
  readonly runner: TenantRunner;
  readonly clock: HlcClock;
  readonly idp: IdpAdminClient | undefined;
  readonly idpLog?: ((e: { op: 'link'; tenantId: string; userId: string | null; outcome: string }) => void) | undefined;
  readonly onEvent?: ((e: OperatorEvent) => void) | undefined;
  /** Tests inject a verifier for the operator client. */
  readonly verifier?: IdTokenVerifier | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

function origin(env: Env, key: string, fallback: string | undefined): string | undefined {
  const raw = env[key]?.trim() || fallback;
  if (!raw) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${key} is not an absolute URL`);
  }
  if (u.pathname !== '/' || u.search || u.hash) throw new Error(`${key} must be an origin (no path)`);
  return u.origin;
}

/** PUBLIC_WEB_URL as an origin; the dev default is the PWA's dev server. Undefined in production when unset. */
export function publicWebUrlFromEnv(env: Env): string | undefined {
  return origin(env, 'PUBLIC_WEB_URL', env['NODE_ENV'] === 'production' ? undefined : 'http://localhost:5173');
}

export function operatorPlaneFromEnv(env: Env, deps: OperatorEnvDeps): OperatorPlane | undefined {
  const prod = env['NODE_ENV'] === 'production';
  const subjects = parseOperatorSubjects(env['OPERATOR_SUBJECTS']);
  if (subjects.size === 0) return undefined;

  const clientId = env['OPERATOR_OIDC_CLIENT_ID']?.trim();
  const webUrl = origin(env, 'OPERATOR_WEB_URL', prod ? undefined : 'http://localhost:5174');
  const publicWebUrl = publicWebUrlFromEnv(env);
  const missing = [
    !clientId && 'OPERATOR_OIDC_CLIENT_ID',
    !webUrl && 'OPERATOR_WEB_URL',
    !publicWebUrl && 'PUBLIC_WEB_URL',
    !deps.oidcConfig && 'OIDC_ISSUER',
    !deps.admin && 'OPERATOR_DATABASE_URL',
  ].filter((m): m is string => typeof m === 'string');
  if (missing.length > 0) {
    // Dev without them: the plane stays off rather than half-on.
    if (!prod) return undefined;
    throw new Error(`OPERATOR_SUBJECTS is set but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not`);
  }

  const config: OidcConfig = {
    ...deps.oidcConfig!,
    clientId: clientId!,
    scope: 'openid profile',
    accountUrl: undefined,
  };
  const auth = createOperatorAuth({
    issuer: deps.issuer,
    signing: deps.signing,
    subjects,
    oidc: { config, verifier: deps.verifier ?? createIdTokenVerifier(config, deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) },
    redirectUris: [`${webUrl!}/callback`],
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.onEvent ? { onEvent: deps.onEvent } : {}),
  });
  return {
    auth,
    webOrigin: webUrl!,
    deps: {
      admin: deps.admin!,
      runner: deps.runner,
      clock: deps.clock,
      idp: deps.idp,
      publicWebUrl: publicWebUrl!,
      idpLog: deps.idpLog,
    },
  };
}
