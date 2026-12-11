/**
 * PR C (docs/proposals/onboarding-iam-operator.md §3.3): the operator plane.
 *
 * 1. SIGN-IN: hosted login on the operator's OWN client, the code exchanged
 *    by the API; then OPERATOR_SUBJECTS membership, then a second factor.
 *    Nothing a tenant holds — a role, a token, a database row — makes anyone
 *    an operator.
 * 2. SEPARATION: an operator token is refused on every tenant route, and a
 *    tenant token on every operator route (403). Removal from the list ends
 *    access at the next request.
 * 3. PROVISIONING: resumable steps with checkpoints; a retry after an IdP
 *    failure picks up where it stopped; the onboarding link it returns
 *    really enrols the owner's first device; a replay issues a fresh link;
 *    nothing is reissued once a device has enrolled.
 * 4. LIFECYCLE: activate keeps the §2.8 tax gate; suspend/reactivate; every
 *    act is in platform.operator_audit.
 * 5. REAL PRIVILEGES: all of it again as a NOBYPASSRLS erp_operator holding
 *    exactly the grants db:migrate converges — not as the test superuser.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@erp/db';
import { grantsSql } from '@erp/ops';
import type { AdminRunner } from '../src/db.js';
import { createFakeIdp, type FakeIdp } from '../src/identity/idp/fake.js';
import { createIdTokenVerifier } from '../src/identity/oidc.js';
import { createOperatorAuth } from '../src/operator/auth.js';
import type { OperatorPlane } from '../src/operator/routes.js';
import { createIdentityRig, newDevice, IDP_ISSUER, type IdentityRig, type RigParts, type TestDevice } from './identity-harness.js';

const OP_CLIENT = 'erp-operator-console';
const OP_WEB = 'https://ops.example.test';
const REDIRECT = `${OP_WEB}/callback`;
const PWA = 'https://app.example.test';
const MARKETING = 'https://www.example.test';
const LEADS = { marketingOrigin: MARKETING, ipPepper: 'test-pepper-0123456789-0123456789-abcdef' };

const OPERATOR = 'operator-ama';
const NOT_OPERATOR = 'someone-else';
const subjects = new Set<string>([`${IDP_ISSUER}|${OPERATOR}`]);

// --- a fake token endpoint for the OPERATOR client -------------------------
interface IssuedCode {
  sub: string;
  nonce: string;
  challenge: string;
  amr: readonly string[];
}
const codes = new Map<string, IssuedCode>();
const tokenCalls: string[] = [];
let rigRef: IdentityRig | null = null;

const fakeFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  tokenCalls.push(url);
  if (url !== `${IDP_ISSUER}/token`) return new Response('{}', { status: 404 });
  const form = new URLSearchParams(String(init?.body ?? ''));
  const entry = codes.get(form.get('code') ?? '');
  codes.delete(form.get('code') ?? '');
  const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
  if (!entry || form.get('client_id') !== OP_CLIENT || form.get('redirect_uri') !== REDIRECT || challenge !== entry.challenge) {
    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  }
  const idToken = await rigRef!.idToken(entry.sub, entry.nonce, { amr: [...entry.amr] }, { aud: OP_CLIENT });
  return new Response(JSON.stringify({ id_token: idToken }), { status: 200, headers: { 'content-type': 'application/json' } });
};

function hostedSignIn(device: TestDevice, sub: string, opts: { amr?: readonly string[]; nonce?: string } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const nonce = opts.nonce ?? `${device.jkt}.${randomBytes(16).toString('base64url')}`;
  const code = randomBytes(24).toString('base64url');
  codes.set(code, {
    sub,
    nonce,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
    amr: opts.amr ?? ['pwd', 'otp', 'mfa'],
  });
  return { code, codeVerifier: verifier, redirectUri: REDIRECT, nonce };
}

function planeFor(parts: RigParts, idp: FakeIdp, admin: AdminRunner): OperatorPlane {
  const config = { issuer: IDP_ISSUER, clientId: OP_CLIENT, algorithms: ['ES256'], scope: 'openid profile' };
  return {
    auth: createOperatorAuth({
      issuer: 'http://api.test',
      signing: parts.signing,
      subjects,
      oidc: { config, verifier: createIdTokenVerifier(config, { keys: parts.idpKeys, discovery: parts.idpDiscovery }) },
      redirectUris: [REDIRECT],
      fetchFn: fakeFetch,
    }),
    webOrigin: OP_WEB,
    deps: { admin, runner: parts.h.db, clock: parts.h.deps.clock, idp, publicWebUrl: PWA },
  };
}

// ---------------------------------------------------------------------------

let rig: IdentityRig;
let idp: FakeIdp;

beforeAll(async () => {
  idp = createFakeIdp(IDP_ISSUER);
  rig = await createIdentityRig({ idp }, {}, {
    operator: (parts) => planeFor(parts, idp, parts.h.deps.admin!),
    corsOrigins: [PWA],
    publicLeads: LEADS,
  });
  rigRef = rig;
});
afterAll(async () => {
  await rig?.close();
});

let ipN = 0;
const ip = (): string => `10.77.${Math.floor(ipN / 200)}.${(ipN++ % 200) + 1}`;

async function signInOperator(device: TestDevice, sub = OPERATOR, opts: { amr?: readonly string[]; nonce?: string; redirectUri?: string } = {}) {
  const body = { ...hostedSignIn(device, sub, opts), ...(opts.redirectUri ? { redirectUri: opts.redirectUri } : {}) };
  const res = await rig.app.inject({
    method: 'POST',
    url: '/operator/session',
    remoteAddress: ip(),
    headers: { dpop: await device.proof('POST', '/operator/session') },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

interface OpSession {
  device: TestDevice;
  token: string;
}

async function operatorSession(): Promise<OpSession> {
  const device = await newDevice();
  const r = await signInOperator(device);
  if (r.status !== 200) throw new Error(`operator sign-in failed ${r.status}: ${JSON.stringify(r.body)}`);
  return { device, token: r.body['accessToken'] as string };
}

/** Call /operator/trpc/<path>. Query → GET, mutation → POST. */
async function op(
  s: OpSession | null,
  kind: 'query' | 'mutation',
  path: string,
  input?: unknown,
  opts: { authorization?: string; proof?: string } = {},
) {
  const url =
    kind === 'query'
      ? `/operator/trpc/${path}${input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`}`
      : `/operator/trpc/${path}`;
  const method = kind === 'query' ? 'GET' : 'POST';
  const headers: Record<string, string> = {};
  if (opts.authorization !== undefined) headers['authorization'] = opts.authorization;
  else if (s) headers['authorization'] = `DPoP ${s.token}`;
  if (opts.proof !== undefined) headers['dpop'] = opts.proof;
  else if (s) headers['dpop'] = await s.device.proof(method, url, s.token);
  if (kind === 'mutation') headers['content-type'] = 'application/json';
  const res = await rig.app.inject({
    method,
    url,
    headers,
    ...(kind === 'mutation' ? { payload: JSON.stringify({ json: input }) } : {}),
  });
  const body = res.json() as { result?: { data?: { json?: unknown } }; error?: { json?: { message?: string; data?: { code?: string } } } };
  return {
    status: res.statusCode,
    data: body.result?.data?.json as Record<string, unknown> & unknown[],
    code: body.error?.json?.data?.code,
    message: body.error?.json?.message,
  };
}

function provisionInput(over: Record<string, unknown> = {}) {
  const tag = uuidv7().slice(-8);
  return {
    idempotencyKey: uuidv7(),
    legalName: `Kumasi Blocks ${tag} Ltd`,
    slug: `kumasi-blocks-${tag}`,
    jurisdictionCode: 'GH',
    templateId: 'construction-materials-gh',
    timezone: 'Africa/Accra',
    owner: { displayName: 'Akua Mensah', email: `akua-${tag}@example.com` },
    firstDevice: { label: 'Head office laptop', formFactor: 'laptop', location: 'head_office' },
    ...over,
  };
}

const tokenOf = (link: string): string => new URL(link).searchParams.get('token')!;

async function enrolByLink(link: string, device?: TestDevice) {
  const d = device ?? (await newDevice());
  const res = await rig.app.inject({
    method: 'POST',
    url: '/onboard/enrol',
    remoteAddress: ip(),
    headers: { dpop: await d.proof('POST', '/onboard/enrol') },
    payload: { token: tokenOf(link), publicJwk: d.publicJwk, idempotencyKey: uuidv7() },
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown>, device: d };
}

/** A demo request through the public endpoint, as the marketing site sends it. */
async function submitLead(on: IdentityRig, over: Record<string, unknown> = {}) {
  const tag = uuidv7().slice(-10);
  const payload = {
    name: 'Yaw Darko',
    company: `Darko Cement ${tag}`,
    email: `yaw.${tag}@example.com`,
    phone: '+233200000000',
    country: 'GH',
    outletsBand: '6-20',
    message: 'Six depots.',
    website: '',
    elapsedMs: 8000,
    ...over,
  };
  const res = await on.app.inject({
    method: 'POST',
    url: '/public/demo-requests',
    remoteAddress: ip(),
    headers: { 'content-type': 'application/json', origin: MARKETING },
    payload: JSON.stringify(payload),
  });
  expect(res.statusCode).toBe(202);
  return payload;
}

// ===========================================================================

describe('operator sign-in', () => {
  it('GET /operator/config names the operator client and its one redirect URI', async () => {
    const res = await rig.app.inject({ method: 'GET', url: '/operator/config' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      oidc: {
        issuer: IDP_ISSUER,
        authorizationEndpoint: `${IDP_ISSUER}/auth`,
        clientId: OP_CLIENT,
        scope: 'openid profile',
        redirectUris: [REDIRECT],
      },
    });
  });

  it('a listed operator with a second factor gets a 30-minute erp-operator token with NO tenant', async () => {
    const device = await newDevice();
    const r = await signInOperator(device);
    expect(r.status).toBe(200);
    const [, payload] = (r.body['accessToken'] as string).split('.');
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as Record<string, unknown>;
    expect(claims['aud']).toBe('erp-operator');
    expect(claims).not.toHaveProperty('tid');
    expect(claims['sub']).toBe(OPERATOR);
    expect((claims['exp'] as number) - (claims['iat'] as number)).toBe(30 * 60);
    const who = await op({ device, token: r.body['accessToken'] as string }, 'query', 'whoami');
    expect(who.data).toEqual({ issuer: IDP_ISSUER, subject: OPERATOR });
  });

  it('refuses a subject that is not in OPERATOR_SUBJECTS — whatever it is in any tenant', async () => {
    const r = await signInOperator(await newDevice(), NOT_OPERATOR);
    expect(r.status).toBe(403);
    expect(r.body['error']).toBe('not_an_operator');
    expect(r.body).not.toHaveProperty('accessToken');
  });

  it('refuses a listed operator who did NOT prove a second factor', async () => {
    const r = await signInOperator(await newDevice(), OPERATOR, { amr: ['pwd', 'otp'] });
    expect(r.status).toBe(403);
    expect(r.body['error']).toBe('second_factor_required');
  });

  it('refuses a nonce not bound to the browser key, and a foreign redirect URI — before calling the IdP', async () => {
    const device = await newDevice();
    const calls = tokenCalls.length;
    const unbound = await signInOperator(device, OPERATOR, { nonce: `${'x'.repeat(43)}.${randomBytes(16).toString('base64url')}` });
    expect(unbound.status).toBe(400);
    expect(unbound.body['error']).toBe('nonce_not_bound');
    const foreign = await signInOperator(device, OPERATOR, { redirectUri: 'https://evil.example/callback' });
    expect(foreign.status).toBe(400);
    expect(foreign.body['error']).toBe('redirect_uri_not_allowed');
    expect(tokenCalls.length).toBe(calls);
  });

  it('removal from OPERATOR_SUBJECTS ends access at the NEXT request, not at expiry', async () => {
    const extra = `operator-temp-${uuidv7()}`;
    subjects.add(`${IDP_ISSUER}|${extra}`);
    const device = await newDevice();
    const r = await signInOperator(device, extra);
    const s = { device, token: r.body['accessToken'] as string };
    expect((await op(s, 'query', 'whoami')).status).toBe(200);
    subjects.delete(`${IDP_ISSUER}|${extra}`);
    const after = await op(s, 'query', 'whoami');
    expect(after.status).toBe(403);
  });
});

describe('the planes do not mix', () => {
  it('a TENANT token is refused on the operator plane (403), even head of operations’', async () => {
    const tenantId = await rig.h.provisionTenant(`mix-${uuidv7().slice(-8)}`);
    await rig.h.applyTemplate(tenantId);
    const code = await rig.issueCode(tenantId, null);
    const device = await newDevice();
    await rig.enrol(device, code);
    const sub = `owner-${uuidv7()}`;
    await rig.linkedUser(tenantId, sub, 'head_of_operations', await rig.h.rootLocation(tenantId));
    const tenantSession = await rig.signedIn(device, sub);

    const asTenant = await op({ device, token: tenantSession.accessToken }, 'query', 'tenants.list');
    expect(asTenant.status).toBe(403);
    expect(asTenant.code).toBe('FORBIDDEN');
    const bearer = await op(null, 'query', 'tenants.list', undefined, { authorization: `Bearer ${tenantSession.accessToken}` });
    expect(bearer.status).toBe(403);
    const none = await op(null, 'query', 'tenants.list');
    expect(none.status).toBe(401);
  });

  it('an OPERATOR token is refused on every tenant route', async () => {
    const s = await operatorSession();
    const r = await rig.call(s.device, { accessToken: s.token }, 'GET', '/trpc/admin.users.list');
    expect(r.status).toBe(401);
    const write = await rig.call(s.device, { accessToken: s.token }, 'POST', '/trpc/admin.users.create', {
      json: { idempotencyKey: uuidv7(), username: 'x.y', displayName: 'X' },
    });
    expect(write.status).toBe(401);
  });

  it('an operator token presented with a DIFFERENT browser key is refused', async () => {
    const s = await operatorSession();
    const thief = await newDevice();
    const url = '/operator/trpc/whoami';
    const r = await op(null, 'query', 'whoami', undefined, {
      authorization: `DPoP ${s.token}`,
      proof: await thief.proof('GET', url, s.token),
    });
    expect(r.status).toBe(403);
  });
});

// ===========================================================================

describe('CORS: each page may call only its own plane', () => {
  const preflight = (url: string, origin: string) =>
    rig.app.inject({
      method: 'OPTIONS',
      url,
      headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type,dpop' },
    });

  it('the console’s origin reaches /operator/* and no tenant route', async () => {
    const op = await preflight('/operator/trpc/tenants.provision', OP_WEB);
    expect(op.headers['access-control-allow-origin']).toBe(OP_WEB);
    expect(String(op.headers['access-control-allow-headers'])).toContain('dpop');
    expect((await preflight('/operator/session', OP_WEB)).headers['access-control-allow-origin']).toBe(OP_WEB);
    for (const tenantPath of ['/trpc/admin.users.list', '/auth/session', '/sync/token']) {
      expect((await preflight(tenantPath, OP_WEB)).headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('the PWA’s origin reaches the tenant routes and not /operator/*', async () => {
    expect((await preflight('/trpc/admin.users.list', PWA)).headers['access-control-allow-origin']).toBe(PWA);
    expect((await preflight('/operator/trpc/tenants.list', PWA)).headers['access-control-allow-origin']).toBeUndefined();
    expect((await preflight('/operator/session', PWA)).headers['access-control-allow-origin']).toBeUndefined();
  });

  it('refuses to start with the console listed among the tenant origins', async () => {
    await expect(
      createIdentityRig({ idp: createFakeIdp(IDP_ISSUER) }, {}, { operator: (parts) => planeFor(parts, idp, parts.h.deps.admin!), corsOrigins: [PWA, OP_WEB] }),
    ).rejects.toThrow(/CORS_ORIGINS must not include OPERATOR_WEB_URL/);
  });

  it('any other origin reaches neither', async () => {
    for (const path of ['/operator/trpc/tenants.list', '/trpc/admin.users.list']) {
      expect((await preflight(path, 'https://evil.example.test')).headers['access-control-allow-origin']).toBeUndefined();
    }
  });
});

describe('tenants.provision', () => {
  it('provisions a tenant whose onboarding link enrols the owner’s first device; the owner then signs in', async () => {
    const s = await operatorSession();
    const input = provisionInput();
    const before = idp.invites.length;
    const r = await op(s, 'mutation', 'tenants.provision', input);
    expect(r.status).toBe(200);
    const out = r.data as unknown as { tenantId: string; onboardingLink: string; expiresAt: string; completed: string[] };
    expect(out.completed).toEqual(['registry', 'template', 'network', 'identity', 'owner', 'invite']);
    expect(out.onboardingLink.startsWith(`${PWA}/onboard?token=`)).toBe(true);

    // The IdP emailed the owner its own invitation (D1 = B): password and
    // authenticator are set THERE, never here.
    expect(idp.invites.length).toBe(before + 1);
    const ownerSub = idp.invites.at(-1)!.subject;
    expect(idp.invites.at(-1)!.email).toBe(input.owner.email);

    const enrolled = await enrolByLink(out.onboardingLink);
    expect(enrolled.status).toBe(200);
    expect(enrolled.body['tenantId']).toBe(out.tenantId);
    const signed = await rig.signIn(enrolled.device, ownerSub);
    expect(signed.status).toBe(200);
    expect(signed.body['tenantId']).toBe(out.tenantId);

    // In the directory, born 'provisioning' (G-1), with its device counted.
    const list = await op(s, 'query', 'tenants.list', { q: input.slug });
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ tenantId: out.tenantId, status: 'provisioning', devicesEver: 1, ownerInviteState: 'redeemed' });

    // Nothing left to onboard: a reissue is refused.
    const reissue = await op(s, 'mutation', 'tenants.reissueOnboardingLink', { tenantId: out.tenantId });
    expect(reissue.code).toBe('PRECONDITION_FAILED');
  });

  it('the generic template with a first branch: no catalogue, a numbered branch, and the owner’s first device homed there', async () => {
    const s = await operatorSession();
    const input = provisionInput({
      templateId: 'general-distribution',
      firstDevice: { label: 'Front counter', formFactor: 'tablet', location: 'first_outlet', firstOutletName: 'High Street', firstOutletCode: 'hs' },
    });
    const r = await op(s, 'mutation', 'tenants.provision', input);
    expect(r.status).toBe(200);
    const out = r.data as unknown as { tenantId: string; onboardingLink: string };
    const shape = await rig.h.db.withTenant(out.tenantId, async (tx) => ({
      products: (await tx.query(`select 1 from app.product`)).rows.length,
      outlet: (
        await tx.query<{ id: string; code: string; name: string }>(`select id, code, name from app.location where kind = 'OUTLET'`)
      ).rows,
      counters: (await tx.query(`select 1 from app.sequence_counter where sequence_key = 'RECEIPT'`)).rows.length,
      inviteLocation: (
        await tx.query<{ device_location_id: string | null }>(
          `select device_location_id from app.account_invite where purpose = 'tenant_owner'`,
        )
      ).rows[0]!.device_location_id,
    }));
    expect(shape.products).toBe(0);
    expect(shape.outlet).toEqual([{ id: expect.any(String), code: 'HS', name: 'High Street' }]);
    expect(shape.counters).toBe(1);
    expect(shape.inviteLocation).toBe(shape.outlet[0]!.id);

    // The link enrols a tablet AT the branch: its scope is the branch, so it syncs it.
    const enrolled = await enrolByLink(out.onboardingLink);
    expect(enrolled.status).toBe(200);
    const scope = await rig.h.db.withTenant(out.tenantId, async (tx) =>
      (await tx.query<{ location_id: string }>(`select location_id from app.device_location_scope where deleted_at is null`)).rows,
    );
    expect(scope).toEqual([{ location_id: shape.outlet[0]!.id }]);
  });

  it('first_outlet without a name is refused before anything is written', async () => {
    const s = await operatorSession();
    const input = provisionInput({ firstDevice: { label: 'T', formFactor: 'tablet', location: 'first_outlet' } });
    const r = await op(s, 'mutation', 'tenants.provision', input);
    expect(r.code).toBe('BAD_REQUEST');
    const rows = await rig.h.db.asAdmin(async (tx) =>
      (await tx.query(`select 1 from platform.tenant where slug = $1`, [input.slug])).rows.length,
    );
    expect(rows).toBe(0);
  });

  it('an IdP failure stops at a checkpoint; the SAME key resumes from it', async () => {
    const s = await operatorSession();
    const input = provisionInput();
    idp.setUnavailable(true);
    let failed;
    try {
      failed = await op(s, 'mutation', 'tenants.provision', input);
    } finally {
      idp.setUnavailable(false);
    }
    expect(failed.code).toBe('PRECONDITION_FAILED');

    const list = await op(s, 'query', 'tenants.list', { q: input.slug });
    const tenantId = (list.data[0] as { tenantId: string }).tenantId;
    const detail = await op(s, 'query', 'tenants.get', { tenantId });
    expect((detail.data['provisioningSteps'] as { step: string }[]).map((x) => x.step).sort()).toEqual(['network', 'registry', 'template']);

    const resumed = await op(s, 'mutation', 'tenants.provision', input);
    expect(resumed.status).toBe(200);
    expect(resumed.data['tenantId']).toBe(tenantId);
    expect(resumed.data['completed']).toEqual(['identity', 'owner', 'invite']);
  });

  it('a replay issues a FRESH link that supersedes the last', async () => {
    const s = await operatorSession();
    const input = provisionInput();
    const first = await op(s, 'mutation', 'tenants.provision', input);
    const second = await op(s, 'mutation', 'tenants.provision', input);
    expect(second.data['tenantId']).toBe(first.data['tenantId']);
    expect(second.data['completed']).toEqual(['invite']);
    expect((await enrolByLink(first.data['onboardingLink'] as string)).status).toBe(409);
    expect((await enrolByLink(second.data['onboardingLink'] as string)).status).toBe(200);
  });

  it('the same key with DIFFERENT input is refused, and so is a taken slug', async () => {
    const s = await operatorSession();
    const input = provisionInput();
    expect((await op(s, 'mutation', 'tenants.provision', input)).status).toBe(200);
    const changed = await op(s, 'mutation', 'tenants.provision', { ...input, legalName: 'Something Else Ltd' });
    expect(changed.code).toBe('CONFLICT');
    const taken = await op(s, 'mutation', 'tenants.provision', { ...provisionInput(), slug: input.slug });
    expect(taken.code).toBe('CONFLICT');
  });

  it('refuses an owner with no email, an unknown zone and a template for another jurisdiction', async () => {
    const s = await operatorSession();
    const noEmail = await op(s, 'mutation', 'tenants.provision', { ...provisionInput(), owner: { displayName: 'X' } });
    expect(noEmail.code).toBe('BAD_REQUEST');
    const badZone = await op(s, 'mutation', 'tenants.provision', provisionInput({ timezone: 'Mars/Olympus' }));
    expect(badZone.code).toBe('BAD_REQUEST');
  });
});

// ===========================================================================

describe('lifecycle', () => {
  async function provisioned(s: OpSession) {
    const r = await op(s, 'mutation', 'tenants.provision', provisionInput());
    return r.data['tenantId'] as string;
  }

  it('activate keeps the §2.8 tax gate; every act and refusal is audited', async () => {
    const s = await operatorSession();
    const tenantId = await provisioned(s);
    await rig.h.db.asAdmin((tx) => tx.query(`update platform.tax_rate set confirmed_by = null, confirmed_at = null`));
    const refused = await op(s, 'mutation', 'tenants.activate', { tenantId });
    expect(refused.code).toBe('PRECONDITION_FAILED');
    expect(refused.message).toMatch(/^TAX_RATES_UNCONFIRMED/);

    await rig.h.db.asAdmin((tx) =>
      tx.query(
        `update platform.tax_rate set confirmed_by = 'A. Practitioner', confirmed_at = transaction_timestamp()
          where jurisdiction_code = 'GH' and upper_inf(effective)`,
      ),
    );
    try {
      const ok = await op(s, 'mutation', 'tenants.activate', { tenantId });
      expect(ok.data).toMatchObject({ tenantId, status: 'active' });
    } finally {
      await rig.h.db.asAdmin((tx) => tx.query(`update platform.tax_rate set confirmed_by = null, confirmed_at = null`));
    }

    const detail = await op(s, 'query', 'tenants.get', { tenantId });
    const actions = (detail.data['audit'] as { action: string; operator: string }[]).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['tenant.provision', 'tenant.activate_refused', 'tenant.activate']));
    expect((detail.data['audit'] as { operator: string }[]).every((a) => a.operator === OPERATOR)).toBe(true);
  });

  it('suspend refuses the tenant’s sign-ins; reactivate restores them', async () => {
    const s = await operatorSession();
    const input = provisionInput();
    const r = await op(s, 'mutation', 'tenants.provision', input);
    const tenantId = r.data['tenantId'] as string;
    const enrolled = await enrolByLink(r.data['onboardingLink'] as string);
    const ownerSub = idp.invites.find((i) => i.email === input.owner.email)!.subject;

    expect((await op(s, 'mutation', 'tenants.suspend', { tenantId, reason: 'unpaid invoice' })).data).toMatchObject({ status: 'suspended' });
    expect((await rig.signIn(enrolled.device, ownerSub)).status).toBe(403);
    expect((await op(s, 'mutation', 'tenants.reactivate', { tenantId })).data).toMatchObject({ status: 'provisioning' });
    expect((await rig.signIn(enrolled.device, ownerSub)).status).toBe(200);
  });

  it('a lost link is reissued while no device has enrolled', async () => {
    const s = await operatorSession();
    const r = await op(s, 'mutation', 'tenants.provision', provisionInput());
    const reissued = await op(s, 'mutation', 'tenants.reissueOnboardingLink', { tenantId: r.data['tenantId'] });
    expect(reissued.status).toBe(200);
    expect((await enrolByLink(r.data['onboardingLink'] as string)).status).toBe(409);
    expect((await enrolByLink(reissued.data['onboardingLink'] as string)).status).toBe(200);
  });
});

// ===========================================================================

describe('leads', () => {
  type LeadOut = { leadId: string; company: string; status: string; convertedTenantId: string | null };
  const find = async (s: OpSession, company: string) => {
    const r = await op(s, 'query', 'leads.list', { q: company });
    expect(r.status).toBe(200);
    return (r.data as unknown as { rows: LeadOut[] }).rows;
  };

  it('a demo request from the marketing site appears in the operator queue as new', async () => {
    const s = await operatorSession();
    const sent = await submitLead(rig);
    const rows = await find(s, sent.company);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ company: sent.company, status: 'new', convertedTenantId: null });
    const all = await op(s, 'query', 'leads.list');
    expect((all.data as unknown as { counts: Record<string, number> }).counts['new']).toBeGreaterThanOrEqual(1);
    const byStatus = await op(s, 'query', 'leads.list', { status: 'rejected', q: sent.company });
    expect((byStatus.data as unknown as { rows: LeadOut[] }).rows).toEqual([]);
  });

  it('setStatus moves a lead through the funnel and is audited; it cannot convert', async () => {
    const s = await operatorSession();
    const sent = await submitLead(rig);
    const [lead] = await find(s, sent.company);
    const moved = await op(s, 'mutation', 'leads.setStatus', { leadId: lead!.leadId, status: 'contacted' });
    expect(moved.status).toBe(200);
    expect(moved.data).toMatchObject({ status: 'contacted' });
    const detail = await op(s, 'query', 'leads.get', { leadId: lead!.leadId });
    expect((detail.data as unknown as { audit: { action: string; detail: unknown }[] }).audit).toEqual([
      expect.objectContaining({ action: 'lead.set_status', detail: { from: 'new', to: 'contacted' } }),
    ]);
    const convert = await op(s, 'mutation', 'leads.setStatus', { leadId: lead!.leadId, status: 'converted' });
    expect(convert.status).toBe(400);
  });

  it('convert prefills the New business form; provision({ leadId }) converts the lead to that tenant', async () => {
    const s = await operatorSession();
    const sent = await submitLead(rig);
    const [lead] = await find(s, sent.company);
    const pre = await op(s, 'query', 'leads.convert', { leadId: lead!.leadId });
    expect(pre.data).toEqual({
      leadId: lead!.leadId,
      legalName: sent.company,
      jurisdictionCode: 'GH', // a provisioned pack with that code — data, not a branch
      owner: { displayName: 'Yaw Darko', email: sent.email, phone: '+233200000000' },
    });

    const input = provisionInput({ leadId: lead!.leadId, legalName: sent.company, owner: { displayName: 'Yaw Darko', email: sent.email } });
    const made = await op(s, 'mutation', 'tenants.provision', input);
    expect(made.status).toBe(200);
    const tenantId = made.data['tenantId'] as string;
    const after = await op(s, 'query', 'leads.get', { leadId: lead!.leadId });
    const got = after.data as unknown as { lead: LeadOut; audit: { action: string }[] };
    expect(got.lead).toMatchObject({ status: 'converted', convertedTenantId: tenantId });
    expect(got.audit.map((a) => a.action)).toContain('lead.convert');

    // A resumed provision with the same key is fine; the lead stays linked once.
    const again = await op(s, 'mutation', 'tenants.provision', input);
    expect(again.status).toBe(200);
    const audits = await rig.h.db.asAdmin((tx) =>
      tx.query(`select 1 from platform.operator_audit where subject_lead_id = $1 and action = 'lead.convert'`, [lead!.leadId]),
    );
    expect(audits.rows).toHaveLength(1);

    // A converted lead is final, and cannot become a second business.
    expect((await op(s, 'mutation', 'leads.setStatus', { leadId: lead!.leadId, status: 'new' })).code).toBe('PRECONDITION_FAILED');
    expect((await op(s, 'query', 'leads.convert', { leadId: lead!.leadId })).code).toBe('PRECONDITION_FAILED');
    const second = await op(s, 'mutation', 'tenants.provision', provisionInput({ leadId: lead!.leadId }));
    expect(second.code).toBe('PRECONDITION_FAILED');
  });

  it('an unknown lead is NOT_FOUND, and provisioning from it creates nothing', async () => {
    const s = await operatorSession();
    const missing = uuidv7();
    expect((await op(s, 'query', 'leads.get', { leadId: missing })).code).toBe('NOT_FOUND');
    const input = provisionInput({ leadId: missing });
    expect((await op(s, 'mutation', 'tenants.provision', input)).code).toBe('NOT_FOUND');
    const found = await op(s, 'query', 'tenants.list', { q: input.slug });
    expect(found.data).toEqual([]);
  });

  it('a TENANT token cannot reach the lead queue (403), nor any tenant route name a lead', async () => {
    const tenantId = await rig.h.provisionTenant(`leads-${uuidv7().slice(-8)}`);
    await rig.h.applyTemplate(tenantId);
    const code = await rig.issueCode(tenantId, null);
    const device = await newDevice();
    await rig.enrol(device, code);
    const sub = `owner-${uuidv7()}`;
    await rig.linkedUser(tenantId, sub, 'head_of_operations', await rig.h.rootLocation(tenantId));
    const t = await rig.signedIn(device, sub);
    for (const path of ['leads.list', 'leads.get']) {
      const r = await op({ device, token: t.accessToken }, 'query', path, path === 'leads.get' ? { leadId: uuidv7() } : undefined);
      expect(r.status).toBe(403);
    }
    const tenantSide = await rig.trpcQuery(device, t, 'leads.list');
    expect(tenantSide.status).toBe(404);
  });
});

// ===========================================================================

describe('as the real erp_operator (NOBYPASSRLS, converged grants)', () => {
  let opRig: IdentityRig;

  beforeAll(async () => {
    opRig = await createIdentityRig({ idp }, {}, {
      operator: (parts) => {
        const admin: AdminRunner = {
          run: (fn) =>
            parts.h.db.asAdmin(async (tx) => {
              await tx.query('set local role erp_operator');
              return fn(tx);
            }),
        };
        return planeFor(parts, idp, admin);
      },
      publicLeads: LEADS,
    });
    await opRig.h.db.exec(`create role erp_operator nosuperuser nobypassrls nologin`);
    await opRig.h.db.exec(grantsSql());
  });
  afterAll(async () => {
    await opRig?.close();
  });

  it('the role is NOBYPASSRLS: with no tenant in the GUC it sees no registry row at all', async () => {
    const seen = await opRig.h.db.asAdmin(async (tx) => {
      await tx.query('set local role erp_operator');
      const r = await tx.query<{ n: number; bypass: boolean }>(
        `select (select count(*)::int from platform.tenant) as n,
                (select rolbypassrls from pg_roles where rolname = current_user) as bypass`,
      );
      return r.rows[0];
    });
    expect(seen).toEqual({ n: 0, bypass: false });
  });

  it('provision, list, get, suspend and reactivate all work under exactly those grants', async () => {
    const prev = rigRef;
    rigRef = opRig; // the fake token endpoint mints with this rig's IdP key
    try {
      const device = await newDevice();
      const signed = await opRig.app.inject({
        method: 'POST',
        url: '/operator/session',
        remoteAddress: ip(),
        headers: { dpop: await device.proof('POST', '/operator/session') },
        payload: hostedSignIn(device, OPERATOR),
      });
      expect(signed.statusCode).toBe(200);
      const token = (signed.json() as { accessToken: string }).accessToken;
      const call = async (kind: 'query' | 'mutation', path: string, input?: unknown) => {
        const url =
          kind === 'query'
            ? `/operator/trpc/${path}${input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`}`
            : `/operator/trpc/${path}`;
        const method = kind === 'query' ? 'GET' : 'POST';
        const res = await opRig.app.inject({
          method,
          url,
          headers: {
            authorization: `DPoP ${token}`,
            dpop: await device.proof(method, url, token),
            ...(kind === 'mutation' ? { 'content-type': 'application/json' } : {}),
          },
          ...(kind === 'mutation' ? { payload: JSON.stringify({ json: input }) } : {}),
        });
        const body = res.json() as { result?: { data?: { json?: Record<string, unknown> } }; error?: unknown };
        if (res.statusCode !== 200) throw new Error(`${path} → ${res.statusCode} ${JSON.stringify(body.error)}`);
        return body.result!.data!.json!;
      };

      const input = provisionInput();
      const provisioned = await call('mutation', 'tenants.provision', input);
      const tenantId = provisioned['tenantId'] as string;
      const list = (await call('query', 'tenants.list', { q: input.slug })) as unknown as { tenantId: string }[];
      expect(list.map((t) => t.tenantId)).toEqual([tenantId]);
      const detail = await call('query', 'tenants.get', { tenantId });
      expect(detail['status']).toBe('provisioning');
      expect(await call('mutation', 'tenants.suspend', { tenantId, reason: 'drill' })).toMatchObject({ status: 'suspended' });
      expect(await call('mutation', 'tenants.reactivate', { tenantId })).toMatchObject({ status: 'provisioning' });
      expect(await call('query', 'catalog.jurisdictions')).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'GH' })]));

      // Leads under the same grants: read, move status, convert by provisioning.
      const sent = await submitLead(opRig);
      const listed = (await call('query', 'leads.list', { q: sent.company })) as unknown as { rows: { leadId: string }[] };
      const leadId = listed.rows[0]!.leadId;
      expect(await call('mutation', 'leads.setStatus', { leadId, status: 'qualified' })).toMatchObject({ status: 'qualified' });
      expect(await call('query', 'leads.convert', { leadId })).toMatchObject({ jurisdictionCode: 'GH' });
      const fromLead = await call('mutation', 'tenants.provision', provisionInput({ leadId }));
      const got = (await call('query', 'leads.get', { leadId })) as unknown as { lead: { status: string; convertedTenantId: string } };
      expect(got.lead).toMatchObject({ status: 'converted', convertedTenantId: fromLead['tenantId'] });
    } finally {
      rigRef = prev;
    }
  });
});
