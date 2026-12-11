/**
 * The browser half of an OpenID Connect authorization-code sign-in with PKCE,
 * shared by the PWA and the operator console. The browser only NAVIGATES to
 * the provider; our API exchanges the code (so the provider's origin never
 * enters a page's connect-src).
 *
 * The nonce is `${keyJkt}.${random}`: the API checks its prefix against the
 * key that signed the request's DPoP proof, which binds the id_token to this
 * browser's key. `state` is checked here, so a callback this tab did not start
 * is refused before anything is sent anywhere.
 */
import { randomB64url, sha256B64url } from './webcrypto.js';

export interface AuthorizationServer {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly scope: string;
}

export interface PendingAuthorization {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly createdAtMs: number;
}

export async function prepareAuthorization(
  server: AuthorizationServer,
  keyJkt: string,
  redirectUri: string,
  opts: { prompt?: 'login' | undefined; nowMs?: number | undefined } = {},
): Promise<{ url: string; pending: PendingAuthorization }> {
  const verifier = randomB64url(32);
  const challenge = await sha256B64url(verifier);
  const state = randomB64url(16);
  const nonce = `${keyJkt}.${randomB64url(16)}`;
  const url = new URL(server.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', server.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', server.scope);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (opts.prompt) url.searchParams.set('prompt', opts.prompt);
  return {
    url: url.toString(),
    pending: { state, nonce, verifier, redirectUri, createdAtMs: opts.nowMs ?? Date.now() },
  };
}

export const PENDING_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;

/** The code from a callback this tab started, or an Error saying why not. */
export function readAuthorizationCallback(
  callbackUrl: string,
  pending: Pick<PendingAuthorization, 'state' | 'createdAtMs'>,
  nowMs: number = Date.now(),
): string {
  const cb = new URL(callbackUrl);
  const error = cb.searchParams.get('error');
  if (error) throw new Error(`the sign-in provider refused: ${error}`);
  if (cb.searchParams.get('state') !== pending.state) {
    // A callback this tab did not start — CSRF or a stale tab. Refused.
    throw new Error('this sign-in was not started on this device');
  }
  if (nowMs - pending.createdAtMs > PENDING_AUTHORIZATION_TTL_MS) throw new Error('the sign-in took too long — start again');
  const code = cb.searchParams.get('code');
  if (!code) throw new Error('the sign-in provider returned no code');
  return code;
}
