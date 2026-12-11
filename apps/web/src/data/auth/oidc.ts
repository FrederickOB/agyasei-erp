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
import { randomB64url, sha256B64url } from './webcrypto';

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
  const verifier = randomB64url(32);
  const challenge = await sha256B64url(verifier);
  const state = randomB64url(16);
  const nonce = `${deviceJkt}.${randomB64url(16)}`;
  const url = new URL(config.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', config.scope);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  // A shared counter tablet: never silently reuse the previous clerk's IdP
  // session. Every sign-in is the person standing here.
  url.searchParams.set('prompt', 'login');
  return {
    url: url.toString(),
    pending: {
      state,
      nonce,
      verifier,
      redirectUri,
      createdAtMs: nowMs,
      accountUrl: config.accountUrl ?? null,
    },
  };
}

/** A pending sign-in older than this is refused: the IdP round trip is minutes, not hours. */
export const PENDING_SIGN_IN_TTL_MS = 10 * 60 * 1000;

/**
 * Read the IdP's redirect back to us: refuse an error, a callback this tab did
 * not start (CSRF, a stale tab) or one that took too long, and return the
 * authorization code. The API exchanges it — not this page.
 */
export function readCallback(callbackUrl: string, pending: PendingSignIn, nowMs: number = Date.now()): string {
  const cb = new URL(callbackUrl);
  const error = cb.searchParams.get('error');
  if (error) throw new Error(`the sign-in provider refused: ${error}`);
  if (cb.searchParams.get('state') !== pending.state) {
    // A callback this tab did not start — CSRF or a stale tab. Refused.
    throw new Error('this sign-in was not started on this device');
  }
  if (nowMs - pending.createdAtMs > PENDING_SIGN_IN_TTL_MS) throw new Error('the sign-in took too long — start again');
  const code = cb.searchParams.get('code');
  if (!code) throw new Error('the sign-in provider returned no code');
  return code;
}
