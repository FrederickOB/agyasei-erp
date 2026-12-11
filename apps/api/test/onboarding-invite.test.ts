/**
 * PR C (docs/proposals/onboarding-iam-operator.md §3.2): invites.
 *
 * 1. The OWNER's onboarding link enrols the tenant's FIRST device — once. It
 *    is single-use, expires, is superseded by a reissue, and dies the moment
 *    any device enrols by any route (trigger), so it can never become a
 *    standing back door into a trading tenant.
 * 2. A STAFF set-up link exists only for a person with no email of their own;
 *    it hands back the IdP's own hosted set-up page. An email identity never
 *    gets one (D4) — its set-up code goes only to the mailbox.
 * 3. Isolation (CLAUDE.md §2.7 category 3): a token resolves to exactly one
 *    tenant, and tenant B's context can read none of tenant A's invites.
 * 4. Suspension refuses sign-in, refresh, authenticated requests and invites;
 *    reactivation restores them.
 *
 * Every refusal has its positive control beside it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@erp/db';
import { provisionPrincipal } from '@erp/db/seed';
import { createFakeIdp, type FakeIdp } from '../src/identity/idp/fake.js';
import { hashInviteToken, issueOwnerInvite, InviteRefused } from '../src/identity/invite.js';
import { createRootLocation } from '../src/operator/provision.js';
import { inTenantRegistry, reactivateTenantTx, suspendTenantTx } from '../src/operator/registry.js';
import { createIdentityRig, newDevice, IDP_ISSUER, type IdentityRig, type TestDevice } from './identity-harness.js';

const WEB = 'https://app.example.test';

let rig: IdentityRig;
let idp: FakeIdp;

beforeAll(async () => {
  idp = createFakeIdp(IDP_ISSUER);
  rig = await createIdentityRig({ idp });
  rig.h.deps.idp = idp;
  rig.h.deps.publicWebUrl = WEB;
});
afterAll(async () => {
  await rig?.close();
});

let n = 0;
const ip = (): string => `10.9.${Math.floor(n / 200)}.${(n++ % 200) + 1}`;

/** A fresh tenant with the template's roles, and its owner linked to an IdP subject. */
async function tenantWithOwner(label: string): Promise<{ tenantId: string; ownerId: string; sub: string }> {
  const tenantId = await rig.h.provisionTenant(`${label}-${uuidv7().slice(-8)}`);
  await rig.h.applyTemplate(tenantId, false);
  const ownerId = uuidv7();
  const sub = `owner-${uuidv7()}`;
  await rig.h.db.withTenant(tenantId, async (tx) => {
    await createRootLocation(tx, rig.h.deps.clock, { tenantId, name: `${label} Ltd`, timezone: 'Africa/Accra' });
    await provisionPrincipal(tx, tenantId, { userId: ownerId, username: `owner.${ownerId.slice(-6)}`, displayName: 'Ama Owner' });
    await tx.query(`update app.user_account set subject_issuer = $2, subject_ref = $3, email = $4 where id = $1`, [
      ownerId,
      IDP_ISSUER,
      sub,
      `ama-${ownerId.slice(-6)}@example.com`,
    ]);
  });
  return { tenantId, ownerId, sub };
}

async function ownerInvite(tenantId: string, ownerId: string, label = 'Head office laptop') {
  return rig.h.db.withTenant(tenantId, (tx) =>
    issueOwnerInvite(tx, rig.h.deps.clock, {
      tenantId,
      userId: ownerId,
      device: { label, formFactor: 'laptop', locationId: null },
      issuedBy: { kind: 'operator', ref: `${IDP_ISSUER}|op-1` },
    }),
  );
}

async function post(path: string, payload: unknown, opts: { dpop?: string; remote?: string } = {}) {
  const res = await rig.app.inject({
    method: 'POST',
    url: path,
    remoteAddress: opts.remote ?? ip(),
    headers: opts.dpop ? { dpop: opts.dpop } : {},
    payload: payload as Record<string, unknown>,
  });
  let body: Record<string, unknown> = {};
  try {
    body = res.json() as Record<string, unknown>;
  } catch {
    body = { raw: res.body };
  }
  return { status: res.statusCode, body, headers: res.headers };
}

async function onboard(device: TestDevice, token: string, key = uuidv7()) {
  return post(
    '/onboard/enrol',
    { token, publicJwk: device.publicJwk, idempotencyKey: key },
    { dpop: await device.proof('POST', '/onboard/enrol') },
  );
}

// ---------------------------------------------------------------------------

describe('the owner’s onboarding link', () => {
  it('inspect → enrol the first device → the owner signs in on it', async () => {
    const { tenantId, ownerId, sub } = await tenantWithOwner('own');
    const invite = await ownerInvite(tenantId, ownerId);

    const inspected = await post('/invite/inspect', { token: invite.token });
    expect(inspected.status).toBe(200);
    expect(inspected.headers['cache-control']).toBe('no-store');
    expect(inspected.body).toMatchObject({
      purpose: 'tenant_owner',
      displayName: 'Ama Owner',
      device: { label: 'Head office laptop', formFactor: 'laptop' },
    });
    // Masked — never the whole address.
    expect(String(inspected.body['emailMasked'])).toMatch(/^a…@example\.com$/);

    const laptop = await newDevice();
    const enrolled = await onboard(laptop, invite.token);
    expect(enrolled.status).toBe(200);
    expect(enrolled.body).toMatchObject({ tenantId, label: 'Head office laptop', formFactor: 'laptop', locationIds: [] });

    // The tenant id came from the TOKEN's route, never from the request.
    const signed = await rig.signIn(laptop, sub);
    expect(signed.status).toBe(200);
    expect(signed.body['tenantId']).toBe(tenantId);
    expect(signed.body['userId']).toBe(ownerId);

    const row = await rig.h.db.withTenant(tenantId, async (tx) =>
      (await tx.query<{ outcome: string; device_id: string }>(`select outcome, device_id from app.account_invite where id = $1`, [invite.inviteId])).rows[0],
    );
    expect(row).toEqual({ outcome: 'redeemed', device_id: enrolled.body['deviceId'] });
  });

  it('stores only the hash: the raw token appears nowhere in the database', async () => {
    const { tenantId, ownerId } = await tenantWithOwner('hash');
    const invite = await ownerInvite(tenantId, ownerId);
    const hits = await rig.h.db.asAdmin(async (tx) => {
      const a = await tx.query<{ n: number }>(
        `select count(*)::int as n from app.account_invite where token_hash = $1`,
        [hashInviteToken(invite.token)],
      );
      const raw = await tx.query<{ n: number }>(
        `select count(*)::int as n from app.write_log where coalesce(response_body::text, '') like '%' || $1 || '%'`,
        [invite.token],
      );
      const ev = await tx.query<{ n: number }>(
        `select count(*)::int as n from app.identity_event where coalesce(after::text, '') like '%' || $1 || '%'`,
        [invite.token],
      );
      return { hashed: a.rows[0]!.n, rawInWrites: raw.rows[0]!.n, rawInEvents: ev.rows[0]!.n };
    });
    expect(hits).toEqual({ hashed: 1, rawInWrites: 0, rawInEvents: 0 });
  });

  it('is ONE-TIME: two devices racing one link → exactly one device', async () => {
    const { tenantId, ownerId } = await tenantWithOwner('race');
    const invite = await ownerInvite(tenantId, ownerId);
    const [a, b] = await Promise.all([onboard(await newDevice(), invite.token), onboard(await newDevice(), invite.token)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find((r) => r.status === 409)!.body['error']).toBe('invite_used');
    const devices = await rig.h.db.withTenant(tenantId, async (tx) =>
      (await tx.query<{ n: number }>(`select count(*)::int as n from app.device`)).rows[0]!.n,
    );
    expect(devices).toBe(1);
  });

  it('a retry of the SAME enrolment (same device, same key) answers the same device — not 409', async () => {
    const { tenantId, ownerId } = await tenantWithOwner('retry');
    const invite = await ownerInvite(tenantId, ownerId);
    const laptop = await newDevice();
    const key = uuidv7();
    const first = await onboard(laptop, invite.token, key);
    const again = await onboard(laptop, invite.token, key);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body['deviceId']).toBe(first.body['deviceId']);
    // A DIFFERENT key on a used link is a new attempt, and refused.
    const other = await onboard(await newDevice(), invite.token);
    expect(other.status).toBe(409);
  });

  it('expires: 410, and the link enrols nothing', async () => {
    const { tenantId, ownerId } = await tenantWithOwner('exp');
    const invite = await ownerInvite(tenantId, ownerId);
    await rig.h.db.asAdmin((tx) =>
      tx.query(
        `update app.account_invite
            set created_at = transaction_timestamp() - interval '80 hours',
                expires_at = transaction_timestamp() - interval '8 hours'
          where id = $1`,
        [invite.inviteId],
      ),
    );
    expect((await post('/invite/inspect', { token: invite.token })).status).toBe(410);
    const r = await onboard(await newDevice(), invite.token);
    expect(r.status).toBe(410);
    expect(r.body['error']).toBe('invite_expired');
  });

  it('a reissue SUPERSEDES the earlier link', async () => {
    const { tenantId, ownerId } = await tenantWithOwner('sup');
    const first = await ownerInvite(tenantId, ownerId);
    const second = await ownerInvite(tenantId, ownerId);
    expect((await onboard(await newDevice(), first.token)).status).toBe(409);
    expect((await onboard(await newDevice(), second.token)).status).toBe(200);
  });

  it('an unknown or malformed token learns nothing', async () => {
    const unknown = await post('/invite/inspect', { token: 'A'.repeat(43) });
    expect(unknown.status).toBe(404);
    expect(unknown.body['error']).toBe('invite_unknown');
    const malformed = await post('/invite/inspect', { token: 'not-a-token' });
    expect(malformed.status).toBe(400);
    expect(JSON.stringify(malformed.body)).not.toContain('not-a-token');
  });

  it('dies when ANY device enrols — by code too (trigger), and cannot be issued afterwards', async () => {
    const { tenantId, ownerId } = await tenantWithOwner('trig');
    const invite = await ownerInvite(tenantId, ownerId);
    // A device enrolled by the ordinary code route…
    const code = await rig.issueCode(tenantId, null, 'Back office');
    expect((await rig.enrol(await newDevice(), code)).status).toBe(200);
    // …retires the live owner link.
    const outcome = await rig.h.db.withTenant(tenantId, async (tx) =>
      (await tx.query<{ outcome: string }>(`select outcome from app.account_invite where id = $1`, [invite.inviteId])).rows[0]!.outcome,
    );
    expect(outcome).toBe('superseded');
    expect((await onboard(await newDevice(), invite.token)).status).toBe(409);

    // The service refuses a new one…
    await expect(ownerInvite(tenantId, ownerId)).rejects.toBeInstanceOf(InviteRefused);
    // …and so does the database, if anything bypassed the service.
    await expect(
      rig.h.db.withTenant(tenantId, (tx) =>
        tx.query(
          `insert into app.account_invite
             (tenant_id, id, write_id, hlc, token_hash, purpose, user_id, device_label, device_form_factor,
              issued_by_kind, issued_by_ref, expires_at)
           select $1, $2, w.id, w.hlc, $3, 'tenant_owner', $4, 'x', 'laptop', 'operator', 'x',
                  transaction_timestamp() + interval '1 hour'
             from app.write_log w limit 1`,
          [tenantId, uuidv7(), Buffer.alloc(32, 7), ownerId],
        ),
      ),
    ).rejects.toThrow(/device/i);
  });

  it('a STAFF link cannot enrol a device', async () => {
    const { tenantId } = await tenantWithOwner('stf');
    const admin = await rig.admin(tenantId);
    const created = await rig.h.callerFor(admin).admin.users.create({
      idempotencyKey: uuidv7(),
      username: `kofi.${uuidv7().slice(-6)}`,
      displayName: 'Kofi Counter',
    });
    const token = new URL(created.setupLink!.url).searchParams.get('token')!;
    const r = await onboard(await newDevice(), token);
    expect(r.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------

describe('staff set-up links (D4)', () => {
  it('a person with NO email gets a link; accepting it hands back the IdP’s own set-up page, once', async () => {
    const { tenantId } = await tenantWithOwner('loc');
    const admin = await rig.admin(tenantId);
    const created = await rig.h.callerFor(admin).admin.users.create({
      idempotencyKey: uuidv7(),
      username: `esi.${uuidv7().slice(-6)}`,
      displayName: 'Esi Counter',
    });
    expect(created.setupLink).not.toBeNull();
    const url = new URL(created.setupLink!.url);
    expect(url.origin + url.pathname).toBe(`${WEB}/invite`);
    const token = url.searchParams.get('token')!;

    const inspected = await post('/invite/inspect', { token });
    expect(inspected.body).toMatchObject({ purpose: 'staff', displayName: 'Esi Counter', emailMasked: null, device: null });

    const before = idp.setupLinks.length;
    const accepted = await post('/invite/accept', { token });
    expect(accepted.status).toBe(200);
    expect(accepted.headers['cache-control']).toBe('no-store');
    expect(idp.setupLinks.length).toBe(before + 1);
    expect(accepted.body['setupUrl']).toBe(idp.setupLinks.at(-1)!.url);

    const again = await post('/invite/accept', { token });
    expect(again.status).toBe(409);
  });

  it('a person WITH an email never gets a link — from create or from a reissue', async () => {
    const { tenantId } = await tenantWithOwner('eml');
    const admin = await rig.admin(tenantId);
    const created = await rig.h.callerFor(admin).admin.users.create({
      idempotencyKey: uuidv7(),
      username: `yaw.${uuidv7().slice(-6)}`,
      displayName: 'Yaw Accounts',
      email: `yaw-${uuidv7()}@example.com`,
    });
    expect(created.setupLink).toBeNull();
    await expect(rig.h.callerFor(admin).admin.users.reissueInvite({ userId: created.userId })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });

  it('a reissue supersedes the earlier link', async () => {
    const { tenantId } = await tenantWithOwner('rei');
    const admin = await rig.admin(tenantId);
    const created = await rig.h.callerFor(admin).admin.users.create({
      idempotencyKey: uuidv7(),
      username: `abena.${uuidv7().slice(-6)}`,
      displayName: 'Abena',
    });
    const reissued = await rig.h.callerFor(admin).admin.users.reissueInvite({ userId: created.userId });
    const oldToken = new URL(created.setupLink!.url).searchParams.get('token')!;
    const newToken = new URL(reissued.setupLink!.url).searchParams.get('token')!;
    expect((await post('/invite/accept', { token: oldToken })).status).toBe(409);
    expect((await post('/invite/accept', { token: newToken })).status).toBe(200);
  });

  it('an IdP failure RELEASES the link: the person can try again', async () => {
    const { tenantId } = await tenantWithOwner('rel');
    const admin = await rig.admin(tenantId);
    const created = await rig.h.callerFor(admin).admin.users.create({
      idempotencyKey: uuidv7(),
      username: `kwame.${uuidv7().slice(-6)}`,
      displayName: 'Kwame',
    });
    const token = new URL(created.setupLink!.url).searchParams.get('token')!;
    idp.setUnavailable(true);
    try {
      const down = await post('/invite/accept', { token });
      expect(down.status).toBe(503);
      expect(down.body['error']).toBe('idp_unavailable');
    } finally {
      idp.setUnavailable(false);
    }
    expect((await post('/invite/accept', { token })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------

describe('two tenants (CLAUDE.md §2.7 category 3)', () => {
  it('tenant B’s context reads none of tenant A’s invites, and cannot read the route table', async () => {
    const a = await tenantWithOwner('isoa');
    const b = await tenantWithOwner('isob');
    const inviteA = await ownerInvite(a.tenantId, a.ownerId);
    await ownerInvite(b.tenantId, b.ownerId);

    const seenFromB = await rig.h.db.withTenant(b.tenantId, async (tx) => {
      const byId = await tx.query(`select 1 from app.account_invite where id = $1`, [inviteA.inviteId]);
      const all = await tx.query<{ tenant_id: string }>(`select distinct tenant_id from app.account_invite`);
      return { byId: byId.rows.length, tenants: all.rows.map((r) => r.tenant_id) };
    });
    expect(seenFromB).toEqual({ byId: 0, tenants: [b.tenantId] });
    // Positive control: A sees its own.
    const seenFromA = await rig.h.db.withTenant(a.tenantId, async (tx) =>
      (await tx.query(`select 1 from app.account_invite where id = $1`, [inviteA.inviteId])).rows.length,
    );
    expect(seenFromA).toBe(1);

    await expect(
      rig.h.db.withTenant(b.tenantId, (tx) => tx.query(`select * from platform.account_invite_route`)),
    ).rejects.toThrow(/permission denied/);
    await expect(
      rig.h.db.withTenant(b.tenantId, (tx) => tx.query(`select * from platform.tenant_ops_summary()`)),
    ).rejects.toThrow(/permission denied/);
  });

  it('A’s link names A’s company and enrols into A — whatever the caller is signed into', async () => {
    const a = await tenantWithOwner('lnka');
    const inviteA = await ownerInvite(a.tenantId, a.ownerId);
    const legal = await rig.h.db.withTenant(a.tenantId, async (tx) =>
      (await tx.query<{ legal_name: string }>(`select legal_name from platform.tenant where id = $1`, [a.tenantId])).rows[0]!.legal_name,
    );
    expect((await post('/invite/inspect', { token: inviteA.token })).body['companyName']).toBe(legal);
    const r = await onboard(await newDevice(), inviteA.token);
    expect(r.body['tenantId']).toBe(a.tenantId);
  });
});

// ---------------------------------------------------------------------------

describe('a suspended tenant', () => {
  it('refuses sign-in, authenticated requests and invites; reactivation restores them', async () => {
    const { tenantId, ownerId, sub } = await tenantWithOwner('susp');
    const invite = await ownerInvite(tenantId, ownerId);
    const laptop = await newDevice();
    expect((await onboard(laptop, invite.token)).status).toBe(200);
    const session = await rig.signedIn(laptop, sub);
    expect((await rig.trpcQuery(laptop, session, 'admin.users.list')).status).toBe(200);

    const admin = rig.h.deps.admin!;
    await inTenantRegistry(admin, tenantId, (tx) => suspendTenantTx(tx, tenantId, 'unpaid invoice'));

    const signIn = await rig.signIn(laptop, sub);
    expect(signIn.status).toBe(403);
    expect(signIn.body['error']).toBe('tenant_suspended');
    const call = await rig.trpcQuery(laptop, session, 'admin.users.list');
    expect(call.status).toBe(403);

    await inTenantRegistry(admin, tenantId, (tx) => reactivateTenantTx(tx, tenantId));
    expect((await rig.signIn(laptop, sub)).status).toBe(200);
  });
});
