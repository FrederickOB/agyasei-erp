/**
 * Invite links in the PWA (PR C): the owner's /onboard link enrols this
 * device with the same key ceremony as a code; a staff /invite link hands
 * over to the sign-in service — and only to ITS origin. The token is read
 * once and stripped from the address bar. Node environment: WebCrypto is
 * real; the server is a scripted fetch.
 */
import { describe, expect, it } from 'vitest';
import { DeviceAuth } from '../src/data/auth/device-auth';
import { acceptInvite, inspectInvite, takeInviteLink } from '../src/data/auth/invite';
import { memoryStore } from '../src/data/auth/store';

const API = 'https://api.example.test';
const ISSUER = 'https://idp.example.test';
const TOKEN = 'A'.repeat(43);

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function scripted(routes: Record<string, (body: Record<string, unknown>) => { status: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body });
    const route = routes[url.replace(API, '')];
    if (!route) return new Response('{}', { status: 404 });
    const r = route(body);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  };
  return { fetchFn, calls };
}

const authConfig = () => ({
  status: 200,
  body: { oidc: { issuer: ISSUER, authorizationEndpoint: `${ISSUER}/auth`, tokenEndpoint: `${ISSUER}/token`, clientId: 'erp-pwa', scope: 'openid profile' } },
});

describe('takeInviteLink', () => {
  it('reads the token once and strips it from the address bar', () => {
    const replaced: string[] = [];
    const link = takeInviteLink({ pathname: '/onboard', search: `?token=${TOKEN}` }, { replaceState: (_s, _t, u) => replaced.push(String(u)) });
    expect(link).toEqual({ kind: 'onboard', token: TOKEN });
    expect(replaced).toEqual(['/onboard']);
  });

  it('a malformed token becomes empty (the screen says so); other paths are not links', () => {
    expect(takeInviteLink({ pathname: '/invite', search: '?token=<script>' })).toEqual({ kind: 'invite', token: '' });
    expect(takeInviteLink({ pathname: '/', search: `?token=${TOKEN}` })).toBeNull();
    expect(takeInviteLink({ pathname: '/auth/callback', search: '?code=x' })).toBeNull();
  });
});

describe('the owner’s link enrols this device', () => {
  it('posts the TOKEN (no code, no tenant) with a DPoP proof from a fresh key, and records the device', async () => {
    const { fetchFn, calls } = scripted({
      '/onboard/enrol': () => ({
        status: 200,
        body: {
          deviceId: '01911111-1111-7111-8111-333333333333',
          tenantId: '01911111-1111-7111-8111-111111111111',
          label: 'Head office laptop',
          formFactor: 'laptop',
          locationIds: [],
        },
      }),
    });
    const auth = new DeviceAuth({ apiUrl: API, store: memoryStore(), fetchFn });
    const enrolled = await auth.enrolByInvite(TOKEN);
    expect(enrolled.label).toBe('Head office laptop');
    const call = calls[0]!;
    expect(call.url).toBe(`${API}/onboard/enrol`);
    expect(Object.keys(call.body).sort()).toEqual(['idempotencyKey', 'publicJwk', 'token']);
    expect(call.body['token']).toBe(TOKEN);
    expect(call.headers['dpop']).toMatch(/^ey/);
    expect((await auth.phase()).kind).toBe('signed-out');
    // A device is enrolled once.
    await expect(auth.enrolByInvite(TOKEN)).rejects.toMatchObject({ code: 'already_enrolled' });
  });

  it('a refused link stores nothing and surfaces the server’s code', async () => {
    const { fetchFn } = scripted({ '/onboard/enrol': () => ({ status: 409, body: { error: 'invite_used', message: 'used' } }) });
    const auth = new DeviceAuth({ apiUrl: API, store: memoryStore(), fetchFn });
    await expect(auth.enrolByInvite(TOKEN)).rejects.toMatchObject({ code: 'invite_used' });
    expect((await auth.phase()).kind).toBe('unenrolled');
  });
});

describe('a staff link hands over to the sign-in service', () => {
  it('inspect parses the contract; accept returns a set-up URL on the issuer’s origin', async () => {
    const { fetchFn } = scripted({
      '/invite/inspect': () => ({
        status: 200,
        body: { purpose: 'staff', companyName: 'Kumasi Blocks Ltd', displayName: 'Esi', emailMasked: null, expiresAt: '2026-12-14T10:00:00.000Z', device: null },
      }),
      '/invite/accept': () => ({ status: 200, body: { setupUrl: `${ISSUER}/ui/login/user/invite?userID=1&code=abc` } }),
      '/auth/config': authConfig,
    });
    expect((await inspectInvite(API, TOKEN, fetchFn)).companyName).toBe('Kumasi Blocks Ltd');
    expect(await acceptInvite(API, TOKEN, fetchFn)).toBe(`${ISSUER}/ui/login/user/invite?userID=1&code=abc`);
  });

  it('refuses to follow a set-up URL on any other origin', async () => {
    const { fetchFn } = scripted({
      '/invite/accept': () => ({ status: 200, body: { setupUrl: 'https://evil.example/phish' } }),
      '/auth/config': authConfig,
    });
    await expect(acceptInvite(API, TOKEN, fetchFn)).rejects.toMatchObject({ code: 'setup_url_untrusted' });
  });
});
