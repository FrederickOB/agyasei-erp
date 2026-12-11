/**
 * PR B (docs/proposals/onboarding-iam-operator.md, decision D1 = hosted login):
 *
 * 1. The second factor (02-security §2.2): anyone holding a permission flagged
 *    is_sensitive signs in with two factors at the IdP — the id_token's `amr`
 *    carries `mfa` — or is refused. Enforced as written (founder, 11 December
 *    2026): counter staff close the till (`cash.session.close`, sensitive), so
 *    they need it too. A role granted AFTER a password-only sign-in ends that
 *    session at its next refresh.
 * 2. The code exchange moves to the API, so the browser never connects to the
 *    IdP: the API calls the token endpoint only for an enrolled, active device
 *    whose nonce is bound to its key, and never echoes what the IdP said.
 * 3. A custom sign-in domain: the IdP's `iss` changes, subjects recorded under
 *    the old one keep working (OIDC_SUBJECT_ISSUER), and only the configured
 *    issuer is ever accepted in a token.
 *
 * Every refusal has its positive control beside it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@erp/db';
import { createIdentityRig, newDevice, IDP_ISSUER, type IdentityRig, type TestDevice } from './identity-harness.js';

// ---------------------------------------------------------------------------
// A fake token endpoint: authorization code + PKCE, one use per code
// ---------------------------------------------------------------------------

interface IssuedCode {
  sub: string;
  nonce: string;
  challenge: string;
  redirectUri: string;
  amr: readonly string[];
}

const codes = new Map<string, IssuedCode>();
const tokenCalls: { url: string; body: string }[] = [];
let tokenEndpointMode: 'ok' | 'down' | 'error500' = 'ok';
let rigRef: IdentityRig | null = null;

const REDIRECT = 'https://app.example.test/auth/callback';

const fakeFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const body = String(init?.body ?? '');
  tokenCalls.push({ url, body });
  if (url !== `${IDP_ISSUER}/token`) return new Response('{}', { status: 404 });
  if (tokenEndpointMode === 'down') throw new TypeError('fetch failed');
  if (tokenEndpointMode === 'error500') return new Response('upstream exploded: internal detail', { status: 500 });
  const form = new URLSearchParams(body);
  const code = form.get('code') ?? '';
  const entry = codes.get(code);
  codes.delete(code);
  const verifier = form.get('code_verifier') ?? '';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  if (
    !entry ||
    form.get('grant_type') !== 'authorization_code' ||
    form.get('client_id') !== 'erp-pwa' ||
    form.get('redirect_uri') !== entry.redirectUri ||
    challenge !== entry.challenge
  ) {
    return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'SECRET-IDP-DETAIL' }), { status: 400 });
  }
  const idToken = await rigRef!.idToken(entry.sub, entry.nonce, { amr: [...entry.amr] });
  return new Response(JSON.stringify({ id_token: idToken, access_token: 'idp-access', refresh_token: 'idp-refresh' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

/** What the hosted sign-in page does: the person signs in, the IdP issues a code. */
function hostedSignIn(device: TestDevice, sub: string, amr: readonly string[] = ['pwd', 'otp', 'mfa']) {
  const verifier = randomBytes(32).toString('base64url');
  const nonce = `${device.jkt}.${randomBytes(16).toString('base64url')}`;
  const code = randomBytes(24).toString('base64url');
  codes.set(code, { sub, nonce, challenge: createHash('sha256').update(verifier).digest('base64url'), redirectUri: REDIRECT, amr });
  return { code, codeVerifier: verifier, redirectUri: REDIRECT, nonce };
}

// ---------------------------------------------------------------------------

let rig: IdentityRig;
let tenantA: string;
let tenantB: string;
let outletA: string;
let outletB: string;

beforeAll(async () => {
  rig = await createIdentityRig({ fetchFn: fakeFetch }, { accountUrl: 'https://idp.test/ui/console/users/me' });
  rigRef = rig;
  tenantA = await rig.h.provisionTenant('mfa-a');
  tenantB = await rig.h.provisionTenant('mfa-b');
  await rig.h.applyTemplate(tenantA, true);
  await rig.h.applyTemplate(tenantB, true);
  outletA = (await rig.h.firstOutlet(tenantA)).id;
  outletB = (await rig.h.firstOutlet(tenantB)).id;
  // Tenant B decided a supervisor counts the till: its counter staff hold no
  // sensitive permission at all. Data, not a code path (CLAUDE.md §2.9).
  await rig.h.revokePermissionFromRole(tenantB, 'counter_staff', 'cash.session.close');
});

afterAll(async () => {
  await rig.close();
});

async function enrolled(tenantId: string, locationId: string) {
  const device = await newDevice();
  const r = await rig.enrol(device, await rig.issueCode(tenantId, locationId));
  expect(r.status).toBe(200);
  return { device, deviceId: r.body['deviceId'] as string };
}

async function sessions(tenantId: string, userId: string) {
  return rig.h.db.withTenant(tenantId, async (tx) =>
    (
      await tx.query<{ second_factor: boolean; revoked_reason: string | null }>(
        `select second_factor, revoked_reason from app.device_session where user_id = $1 order by created_at`,
        [userId],
      )
    ).rows,
  );
}

async function denials(tenantId: string, userId: string, reason: string) {
  return rig.h.db.withTenant(tenantId, async (tx) =>
    Number(
      (
        await tx.query<{ n: string }>(
          `select count(*)::text as n from app.identity_event
            where actor_user_id = $1 and event_class = 'denial' and reason_code = $2`,
          [userId, reason],
        )
      ).rows[0]!.n,
    ),
  );
}

async function refresh(device: TestDevice, token: string) {
  const res = await rig.app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { dpop: await device.proof('POST', '/auth/refresh') },
    payload: { refreshToken: token },
  });
  return { status: res.statusCode, body: res.json() as { refreshToken: string; accessToken: string; error?: string } };
}

async function postSession(device: TestDevice, payload: Record<string, unknown>) {
  const res = await rig.app.inject({
    method: 'POST',
    url: '/auth/session',
    headers: { dpop: await device.proof('POST', '/auth/session') },
    payload,
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown>, raw: res.body };
}

// ---------------------------------------------------------------------------
// 1. The second factor
// ---------------------------------------------------------------------------

describe('a second factor for anyone holding a sensitive permission (02 §2.2)', () => {
  it('an Accounts user signing in with a password alone is refused, audited, and given no session', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    const userId = await rig.linkedUser(tenantA, sub, 'accounts', outletA);

    const refused = await rig.signIn(device, sub, undefined, { amr: ['pwd'] });
    expect(refused.status).toBe(403);
    expect(refused.body['error']).toBe('second_factor_required');
    expect(String(refused.body['message'])).toMatch(/authenticator app/);
    expect(await sessions(tenantA, userId)).toEqual([]);
    expect(await denials(tenantA, userId, 'second_factor_required')).toBe(1);

    // Positive control: the same person, password + TOTP.
    const ok = await rig.signIn(device, sub, undefined, { amr: ['pwd', 'otp', 'mfa'] });
    expect(ok.status).toBe(200);
    expect(await sessions(tenantA, userId)).toEqual([{ second_factor: true, revoked_reason: null }]);
  });

  it('an IdP that sends no amr, or `otp` without `mfa`, proves nothing — refused', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantA, sub, 'head_of_operations', outletA);
    expect((await rig.signIn(device, sub, undefined, { amr: null })).body['error']).toBe('second_factor_required');
    expect((await rig.signIn(device, sub, undefined, { amr: [] })).body['error']).toBe('second_factor_required');
    expect((await rig.signIn(device, sub, undefined, { amr: ['otp'] })).body['error']).toBe('second_factor_required');
    // A non-array amr is no proof either.
    const nonce = `${device.jkt}.${randomBytes(16).toString('base64url')}`;
    const odd = await postSession(device, { idToken: await rig.idToken(sub, nonce, { amr: 'mfa' }), nonce });
    expect(odd.body['error']).toBe('second_factor_required');
    expect((await rig.signIn(device, sub, undefined, { amr: ['pwd', 'otp', 'mfa'] })).status).toBe(200);
  });

  it('counter staff close the till (sensitive), so they need it too — as written', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantA, sub, 'counter_staff', outletA);
    expect((await rig.signIn(device, sub, undefined, { amr: ['pwd'] })).body['error']).toBe('second_factor_required');
    expect((await rig.signIn(device, sub, undefined, { amr: ['pwd', 'otp', 'mfa'] })).status).toBe(200);
  });

  it('someone with NO sensitive permission signs in with a password alone', async () => {
    const { device } = await enrolled(tenantB, outletB);
    const sub = `idp|${uuidv7()}`;
    const userId = await rig.linkedUser(tenantB, sub, 'counter_staff', outletB);
    expect((await rig.signIn(device, sub, undefined, { amr: ['pwd'] })).status).toBe(200);
    expect(await sessions(tenantB, userId)).toEqual([{ second_factor: false, revoked_reason: null }]);
  });

  it('is decided per TENANT: sensitive in tenant A, plain in tenant B — B never sees A\'s grants', async () => {
    // One person, one IdP subject, a user in each tenant (an outside
    // accountant who also helps at another business's counter).
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantA, sub, 'accounts', outletA);
    await rig.linkedUser(tenantB, sub, 'counter_staff', outletB);
    const { device: devA } = await enrolled(tenantA, outletA);
    const { device: devB } = await enrolled(tenantB, outletB);
    expect((await rig.signIn(devB, sub, undefined, { amr: ['pwd'] })).status).toBe(200);
    expect((await rig.signIn(devA, sub, undefined, { amr: ['pwd'] })).body['error']).toBe('second_factor_required');
  });

  it('a sensitive role granted AFTER a password-only sign-in ends the session at its next refresh', async () => {
    const { device } = await enrolled(tenantB, outletB);
    const sub = `idp|${uuidv7()}`;
    const userId = await rig.linkedUser(tenantB, sub, 'counter_staff', outletB);
    const s = await rig.signIn(device, sub, undefined, { amr: ['pwd'] });
    expect(s.status).toBe(200);
    const first = s.body as unknown as { refreshToken: string; accessToken: string };

    // Positive control: before the grant, refresh works.
    const r1 = await refresh(device, first.refreshToken);
    expect(r1.status).toBe(200);

    await rig.h.grantRole(tenantB, userId, 'outlet_manager', outletB);
    const r2 = await refresh(device, r1.body.refreshToken);
    expect(r2.status).toBe(401);
    expect(r2.body.error).toBe('second_factor_required');
    expect(await sessions(tenantB, userId)).toEqual([{ second_factor: false, revoked_reason: 'second_factor_required' }]);
    expect(await denials(tenantB, userId, 'second_factor_required')).toBe(1);
    // Dead for good: the access token and a second refresh are refused.
    expect((await rig.trpcQuery(device, r1.body, 'session.permissions')).status).toBe(401);
    expect((await refresh(device, r1.body.refreshToken)).status).toBe(401);

    // Signing in again WITH the second step works, and that session survives refresh.
    const again = await rig.signIn(device, sub, undefined, { amr: ['pwd', 'otp', 'mfa'] });
    expect(again.status).toBe(200);
    const r3 = await refresh(device, (again.body as unknown as { refreshToken: string }).refreshToken);
    expect(r3.status).toBe(200);
  });

  it('a session that never needed it is not ended merely by refreshing', async () => {
    const { device } = await enrolled(tenantB, outletB);
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantB, sub, 'counter_staff', outletB);
    const s = (await rig.signIn(device, sub, undefined, { amr: ['pwd'] })).body as unknown as { refreshToken: string };
    let token = s.refreshToken;
    for (let i = 0; i < 3; i++) {
      const r = await refresh(device, token);
      expect(r.status).toBe(200);
      token = r.body.refreshToken;
    }
  });

  it('/auth/config tells the PWA where a person adds an authenticator app', async () => {
    const res = await rig.app.inject({ method: 'GET', url: '/auth/config' });
    expect((res.json() as { oidc: Record<string, unknown> }).oidc['accountUrl']).toBe('https://idp.test/ui/console/users/me');
  });
});

// ---------------------------------------------------------------------------
// 2. The code exchange, on the API
// ---------------------------------------------------------------------------

describe('the API exchanges the code, so the browser never talks to the IdP', () => {
  it('code + verifier + nonce → a session, bound to this device, and the IdP\'s own tokens are discarded', async () => {
    const { device, deviceId } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    const userId = await rig.linkedUser(tenantA, sub, 'accounts', outletA);
    const res = await postSession(device, hostedSignIn(device, sub));
    expect(res.status).toBe(200);
    expect(res.body['userId']).toBe(userId);
    expect(res.body['deviceId']).toBe(deviceId);
    expect(res.raw).not.toMatch(/idp-access|idp-refresh/);
  });

  it('the second-factor rule applies to the code path exactly as to the id_token path', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantA, sub, 'accounts', outletA);
    expect((await postSession(device, hostedSignIn(device, sub, ['pwd']))).body['error']).toBe('second_factor_required');
  });

  it('a wrong verifier or a spent code is refused 401, and the IdP\'s words are never echoed', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantA, sub, 'accounts', outletA);
    const req = hostedSignIn(device, sub);
    const bad = await postSession(device, { ...req, codeVerifier: randomBytes(32).toString('base64url') });
    expect(bad.status).toBe(401);
    expect(bad.body['error']).toBe('code_exchange_failed');
    expect(bad.raw).not.toMatch(/SECRET-IDP-DETAIL|invalid_grant/);
    // The code was consumed by that attempt (one use, whatever happens).
    expect((await postSession(device, req)).status).toBe(401);
  });

  it('the IdP unreachable or failing is 503 — retryable — and leaks no upstream detail', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantA, sub, 'accounts', outletA);
    try {
      tokenEndpointMode = 'down';
      const down = await postSession(device, hostedSignIn(device, sub));
      expect(down.status).toBe(503);
      expect(down.body['error']).toBe('oidc_unavailable');
      tokenEndpointMode = 'error500';
      const failing = await postSession(device, hostedSignIn(device, sub));
      expect(failing.status).toBe(503);
      expect(failing.raw).not.toMatch(/exploded|internal detail/);
    } finally {
      tokenEndpointMode = 'ok';
    }
    expect((await postSession(device, hostedSignIn(device, sub))).status).toBe(200);
  });

  it('is not an open relay: an UNENROLLED key, or a nonce bound to another key, never reaches the IdP', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const stranger = await newDevice();
    const sub = `idp|${uuidv7()}`;
    await rig.linkedUser(tenantA, sub, 'accounts', outletA);

    const before = tokenCalls.length;
    const unenrolled = await postSession(stranger, hostedSignIn(stranger, sub));
    expect(unenrolled.status).toBeGreaterThanOrEqual(400);
    const foreignNonce = await postSession(device, hostedSignIn(stranger, sub));
    expect(foreignNonce.status).toBe(400);
    expect(foreignNonce.body['error']).toBe('nonce_not_bound');
    expect(tokenCalls.length).toBe(before);

    // Positive control: the enrolled device's own request does reach it.
    expect((await postSession(device, hostedSignIn(device, sub))).status).toBe(200);
    expect(tokenCalls.length).toBe(before + 1);
  });

  it('the request shape is strict: a verifier outside RFC 7636, or both shapes at once, is a 400', async () => {
    const { device } = await enrolled(tenantA, outletA);
    const sub = `idp|${uuidv7()}`;
    const req = hostedSignIn(device, sub);
    expect((await postSession(device, { ...req, codeVerifier: 'short' })).status).toBe(400);
    expect((await postSession(device, { ...req, idToken: 'x'.repeat(40) })).status).toBe(400);
    expect((await postSession(device, { ...req, tenantId: tenantB })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// 3. A custom sign-in domain
// ---------------------------------------------------------------------------

describe('a custom sign-in domain keeps existing users (OIDC_SUBJECT_ISSUER)', () => {
  const OLD_ISSUER = 'https://erp-instance.zitadel.cloud';
  let moved: IdentityRig;
  let tenant: string;
  let outlet: string;

  beforeAll(async () => {
    // Tokens now say iss = IDP_ISSUER (the custom domain); users were linked
    // under the instance's old hostname.
    moved = await createIdentityRig({}, { subjectIssuer: OLD_ISSUER });
    tenant = await moved.h.provisionTenant('moved-a');
    await moved.h.applyTemplate(tenant, true);
    outlet = (await moved.h.firstOutlet(tenant)).id;
  });

  afterAll(async () => {
    await moved.close();
  });

  async function linkedUnder(issuer: string, sub: string): Promise<string> {
    const userId = await moved.linkedUser(tenant, sub, 'accounts', outlet);
    await moved.h.db.withTenant(tenant, (tx) =>
      tx.query(`update app.user_account set subject_issuer = $2 where id = $1`, [userId, issuer]),
    );
    return userId;
  }

  async function enrolledHere() {
    const device = await newDevice();
    expect((await moved.enrol(device, await moved.issueCode(tenant, outlet))).status).toBe(200);
    return device;
  }

  it('a user recorded under the OLD issuer signs in with a token from the NEW one', async () => {
    const sub = `zid-${uuidv7()}`;
    const userId = await linkedUnder(OLD_ISSUER, sub);
    const r = await moved.signIn(await enrolledHere(), sub);
    expect(r.status).toBe(200);
    expect(r.body['userId']).toBe(userId);
  });

  it('a row under any OTHER issuer — including the new hostname itself — does not match', async () => {
    const sub = `zid-${uuidv7()}`;
    await linkedUnder(IDP_ISSUER, sub);
    expect((await moved.signIn(await enrolledHere(), sub)).body['error']).toBe('no_active_user');
  });

  it('only the configured issuer is accepted IN a token: one claiming the old hostname is refused', async () => {
    const sub = `zid-${uuidv7()}`;
    await linkedUnder(OLD_ISSUER, sub);
    const device = await enrolledHere();
    const nonce = `${device.jkt}.${randomBytes(16).toString('base64url')}`;
    // Same signing key, but iss = the old hostname.
    const { SignJWT } = await import('jose');
    const now = Math.floor(Date.now() / 1000);
    const forged = await new SignJWT({ nonce, amr: ['pwd', 'otp', 'mfa'] })
      .setProtectedHeader({ alg: 'ES256', kid: 'idp-1' })
      .setIssuer(OLD_ISSUER)
      .setAudience('erp-pwa')
      .setSubject(sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(moved.idpPrivate);
    const res = await moved.app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { dpop: await device.proof('POST', '/auth/session') },
      payload: { idToken: forged, nonce },
    });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: string }).error).toBe('id_token_invalid');
  });

  it('new people are recorded under the subject namespace, not the hostname', () => {
    expect(moved.identity.oidcIssuer()).toBe(OLD_ISSUER);
  });
});
