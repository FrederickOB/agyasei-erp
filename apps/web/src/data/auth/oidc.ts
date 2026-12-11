/**
 * The PWA's half of OIDC sign-in: authorization code + PKCE (S256), as a
 * PUBLIC client, against whichever provider the platform was configured with
 * (ADR-0003 A4). The server publishes the endpoints at GET /auth/config, so
 * nothing about the provider is baked into this build.
 *
 * The nonce is `${deviceJkt}.${random}`: the server checks the prefix against
 * the key that signs the DPoP proof on /auth/session, which binds the id_token
 * to THIS device. An id_token lifted from one tablet signs nobody in on another.
 *
 * The browser NAVIGATES to the IdP's hosted sign-in page and back; it never
 * opens a connection to the IdP. The code that comes back is handed, with its
 * PKCE verifier, to our API, which exchanges it at the token endpoint and
 * verifies the id_token. So the page's CSP `connect-src` lists only our API
 * and the sync service, and no IdP token ever sits in this page's memory.
 */
import { authConfigResponse, type AuthConfigResponse } from '@erp/contracts';
import { prepareAuthorization, readAuthorizationCallback, PENDING_AUTHORIZATION_TTL_MS } from '@erp/browser-auth/pkce';

export interface PendingSignIn {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly createdAtMs: number;
  /** Where the person adds an authenticator app, if the server named one. */
  readonly accountUrl?: string | null;
}

export type OidcConfig = NonNullable<AuthConfigResponse['oidc']>;

export async function fetchAuthConfig(apiUrl: string, fetchFn: typeof fetch = fetch): Promise<OidcConfig | null> {
  const res = await fetchFn(`${apiUrl}/auth/config`);
  if (!res.ok) throw new Error(`sign-in configuration unavailable (${res.status})`);
  const parsed = authConfigResponse.safeParse(await res.json());
  if (!parsed.success) throw new Error('sign-in configuration is not in the expected shape');
  return parsed.data.oidc;
}

/** Build the authorize URL and the record the callback must match. */
export async function prepareSignIn(
  config: OidcConfig,
  deviceJkt: string,
  redirectUri: string,
  nowMs: number = Date.now(),
): Promise<{ url: string; pending: PendingSignIn }> {
  // A shared counter tablet: never silently reuse the previous clerk's IdP
  // session. Every sign-in is the person standing here.
  const { url, pending } = await prepareAuthorization(config, deviceJkt, redirectUri, { prompt: 'login', nowMs });
  return { url, pending: { ...pending, accountUrl: config.accountUrl ?? null } };
}

export const PENDING_SIGN_IN_TTL_MS = PENDING_AUTHORIZATION_TTL_MS;

export function readCallback(callbackUrl: string, pending: PendingSignIn, nowMs: number = Date.now()): string {
  return readAuthorizationCallback(callbackUrl, pending, nowMs);
}
