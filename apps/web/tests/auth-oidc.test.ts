/**
 * The PWA's half of hosted sign-in (PR B): it builds the authorize URL, reads
 * the redirect back, and hands the CODE — never a token — to our API. It has
 * no code path that connects to the IdP, which is what lets the web CSP's
 * connect-src leave the IdP out.
 */
import { describe, expect, it } from 'vitest';
import { PENDING_SIGN_IN_TTL_MS, prepareSignIn, readCallback, type OidcConfig } from '../src/data/auth/oidc';

const config: OidcConfig = {
  issuer: 'https://idp.example',
  clientId: 'erp-pwa',
  authorizationEndpoint: 'https://idp.example/oauth/v2/authorize',
  tokenEndpoint: 'https://idp.example/oauth/v2/token',
  scope: 'openid profile',
  accountUrl: 'https://idp.example/ui/console/users/me',
};
const JKT = 'a'.repeat(43);
const REDIRECT = 'https://app.example/auth/callback';

describe('hosted sign-in, the PWA side', () => {
  it('asks for a fresh login with PKCE S256 and a nonce bound to the device key', async () => {
    const { url, pending } = await prepareSignIn(config, JKT, REDIRECT, 1_000);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(config.authorizationEndpoint);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('prompt')).toBe('login');
    expect(u.searchParams.get('nonce')).toBe(pending.nonce);
    expect(pending.nonce.startsWith(`${JKT}.`)).toBe(true);
    // The verifier stays here (it goes to OUR API with the code), never in the URL.
    expect(url).not.toContain(pending.verifier);
    // No token endpoint is kept: nothing here will ever call it.
    expect(pending).not.toHaveProperty('tokenEndpoint');
    expect(pending.accountUrl).toBe(config.accountUrl);
  });

  it('returns the code from a callback this tab started', async () => {
    const { pending } = await prepareSignIn(config, JKT, REDIRECT, 1_000);
    expect(readCallback(`${REDIRECT}?code=abc&state=${pending.state}`, pending, 2_000)).toBe('abc');
  });

  it('refuses an IdP error, a foreign state, a stale round trip, and a missing code', async () => {
    const { pending } = await prepareSignIn(config, JKT, REDIRECT, 1_000);
    expect(() => readCallback(`${REDIRECT}?error=access_denied&state=${pending.state}`, pending, 2_000)).toThrow(/refused/);
    expect(() => readCallback(`${REDIRECT}?code=abc&state=not-mine`, pending, 2_000)).toThrow(/not started on this device/);
    expect(() => readCallback(`${REDIRECT}?code=abc&state=${pending.state}`, pending, 1_000 + PENDING_SIGN_IN_TTL_MS + 1)).toThrow(/too long/);
    expect(() => readCallback(`${REDIRECT}?state=${pending.state}`, pending, 2_000)).toThrow(/no code/);
  });
});
