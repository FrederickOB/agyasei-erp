/**
 * The shared key ceremony (PWA and operator console). Node's WebCrypto is the
 * real thing, so these are the same calls a browser makes.
 */
import { describe, expect, it } from 'vitest';
import {
  b64urlDecode,
  createDpopProof,
  exportPublicJwk,
  generateDeviceKeyPair,
  htu,
  jwkThumbprint,
  PENDING_AUTHORIZATION_TTL_MS,
  prepareAuthorization,
  readAuthorizationCallback,
  sha256B64url,
} from '../src/index.js';

const SERVER = { authorizationEndpoint: 'https://idp.example.test/oauth/v2/authorize?x=1', clientId: 'console', scope: 'openid profile' };
const REDIRECT = 'https://ops.example.test/callback';

const json = (part: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(b64urlDecode(part))) as Record<string, unknown>;

describe('prepareAuthorization', () => {
  it('asks for a code with PKCE S256, and binds the nonce to the key', async () => {
    const { url, pending } = await prepareAuthorization(SERVER, 'JKT', REDIRECT, { nowMs: 1000 });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://idp.example.test/oauth/v2/authorize');
    expect(u.searchParams.get('x')).toBe('1');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('client_id')).toBe('console');
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')).toBe(await sha256B64url(pending.verifier));
    expect(u.searchParams.get('state')).toBe(pending.state);
    expect(pending.nonce.startsWith('JKT.')).toBe(true);
    expect(u.searchParams.get('nonce')).toBe(pending.nonce);
    expect(u.searchParams.has('prompt')).toBe(false);
    expect(pending.verifier).toMatch(/^[A-Za-z0-9\-_]{43,128}$/);
    expect(pending.createdAtMs).toBe(1000);
  });

  it('adds prompt=login only when asked', async () => {
    const { url } = await prepareAuthorization(SERVER, 'JKT', REDIRECT, { prompt: 'login' });
    expect(new URL(url).searchParams.get('prompt')).toBe('login');
  });
});

describe('readAuthorizationCallback', () => {
  const pending = { state: 'S1', createdAtMs: 0 };
  it('returns the code from a callback this tab started', () => {
    expect(readAuthorizationCallback(`${REDIRECT}?code=C&state=S1`, pending, 5)).toBe('C');
  });
  it('refuses another tab’s callback, a provider error, a late return and a missing code', () => {
    expect(() => readAuthorizationCallback(`${REDIRECT}?code=C&state=S2`, pending, 5)).toThrow(/not started/);
    expect(() => readAuthorizationCallback(`${REDIRECT}?error=access_denied&state=S1`, pending, 5)).toThrow(/refused: access_denied/);
    expect(() => readAuthorizationCallback(`${REDIRECT}?code=C&state=S1`, pending, PENDING_AUTHORIZATION_TTL_MS + 1)).toThrow(/too long/);
    expect(() => readAuthorizationCallback(`${REDIRECT}?state=S1`, pending, 5)).toThrow(/no code/);
  });
});

describe('DPoP proofs', () => {
  it('sign method, URL without query or fragment, and the token hash, with a key whose private half cannot be exported', async () => {
    const pair = await generateDeviceKeyPair();
    await expect(crypto.subtle.exportKey('jwk', pair.privateKey)).rejects.toThrow();
    const publicJwk = await exportPublicJwk(pair.publicKey);
    const proof = await createDpopProof({ privateKey: pair.privateKey, publicJwk }, 'post', 'https://api.test/operator/trpc/tenants.list?input=1#x', 'TOKEN', 2_000_000);
    const [h, p, s] = proof.split('.') as [string, string, string];
    expect(json(h)).toMatchObject({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk });
    expect(json(p)).toMatchObject({ htm: 'POST', htu: 'https://api.test/operator/trpc/tenants.list', iat: 2000, ath: await sha256B64url('TOKEN') });
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.publicKey,
      b64urlDecode(s),
      new TextEncoder().encode(`${h}.${p}`),
    );
    expect(ok).toBe(true);
    expect(htu('https://api.test:8443/a/b?c#d')).toBe('https://api.test:8443/a/b');
    expect(await jwkThumbprint(publicJwk)).toMatch(/^[A-Za-z0-9\-_]{43}$/);
  });
});
