/**
 * Users created and disabled THROUGH the IdP admin client, across two real
 * tenants (D4, docs/proposals/onboarding-iam-operator.md §1; CLAUDE.md §2.7
 * category 3).
 *
 * The person at the centre is an outside accountant with ONE identity who
 * works for both tenants. Every assertion here is a way that sharing an
 * identity could leak one tenant to the other — and its positive control.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@erp/db';
import type { VerifiedIdentity } from '../src/auth.js';
import { createFakeIdp, type FakeIdp } from '../src/identity/idp/fake.js';
import { IDP_LINK_FAILED_MESSAGE } from '../src/identity/idp/link.js';
import type { IdpEvent } from '../src/trpc.js';
import { createApiHarness, type ApiHarness } from './util.js';

let h: ApiHarness;
let idp: FakeIdp;
const events: IdpEvent[] = [];
let tenantA: string;
let tenantB: string;
let ownerA: VerifiedIdentity;
let ownerB: VerifiedIdentity;

const key = () => uuidv7();
const uname = (p: string) => `${p}-${uuidv7().slice(-10)}`;

beforeAll(async () => {
  h = await createApiHarness();
  idp = createFakeIdp();
  h.deps.idp = idp;
  h.deps.idpLog = (e) => events.push(e);
  tenantA = await h.provisionTenant('idp-a');
  tenantB = await h.provisionTenant('idp-b');
  await h.applyTemplate(tenantA, false);
  await h.applyTemplate(tenantB, false);
  ownerA = await h.identityFor(tenantA);
  ownerB = await h.identityFor(tenantB);
});

afterAll(async () => {
  await h.close();
});

const subjectOf = (tenantId: string, userId: string) =>
  h.db.withTenant(tenantId, async (tx) =>
    (await tx.query<{ subject_issuer: string; subject_ref: string }>(
      `select subject_issuer, subject_ref from app.user_account where id = $1`,
      [userId],
    )).rows[0]!,
  );

describe('creating a user finds or creates their sign-in identity', () => {
  it('no subject is pasted: the user is linked to the IdP under its issuer, and the invite went to the mailbox', async () => {
    const r = await h.callerFor(ownerA).admin.users.create({
      idempotencyKey: key(), username: uname('ama'), displayName: 'Ama Owusu', email: 'ama@example.com',
    });
    const s = await subjectOf(tenantA, r.userId);
    expect(s.subject_issuer).toBe(idp.issuer);
    expect(idp.invites).toContainEqual({ subject: s.subject_ref, email: 'ama@example.com' });
  });

  it('a person with no email gets an identity of their own, and nothing is emailed', async () => {
    const before = idp.invites.length;
    const r = await h.callerFor(ownerA).admin.users.create({ idempotencyKey: key(), username: uname('kwame'), displayName: 'Kwame' });
    const s = await subjectOf(tenantA, r.userId);
    expect(s.subject_ref).toBeTruthy();
    expect(idp.invites.length).toBe(before);
  });

  it('a retry of the same request replays — the IdP is not asked twice', async () => {
    const input = { idempotencyKey: key(), username: uname('retry'), displayName: 'Retry Person', email: 'retry-adm@example.com' };
    const first = await h.callerFor(ownerA).admin.users.create(input);
    const calls = idp.calls.length;
    const second = await h.callerFor(ownerA).admin.users.create(input);
    expect(second).toEqual(first);
    expect(idp.calls.length).toBe(calls);
  });

  it('the IdP being down creates NO user, and says only the one generic thing', async () => {
    idp.setUnavailable(true);
    const username = uname('down');
    try {
      await expect(
        h.callerFor(ownerA).admin.users.create({ idempotencyKey: key(), username, displayName: 'Down', email: 'down@example.com' }),
      ).rejects.toThrow(IDP_LINK_FAILED_MESSAGE);
    } finally {
      idp.setUnavailable(false);
    }
    const rows = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query(`select 1 from app.user_account where username = $1`, [username])).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('a squatted address is refused with the SAME message as an outage (D4 rules 1 and 4)', async () => {
    idp.seed({ email: 'squat@example.com', emailVerified: false, hasPassword: true });
    await expect(
      h.callerFor(ownerA).admin.users.create({ idempotencyKey: key(), username: uname('sq'), displayName: 'Sq', email: 'squat@example.com' }),
    ).rejects.toThrow(IDP_LINK_FAILED_MESSAGE);
  });
});

describe('one accountant, two tenants', () => {
  let accountant: string;
  let inA: string;
  let inB: string;

  beforeAll(async () => {
    // The accountant already exists at the IdP and has completed set-up.
    accountant = idp.seed({ email: 'books@accountants.example', emailVerified: true, hasPassword: true }).subject;
    inA = (await h.callerFor(ownerA).admin.users.create({
      idempotencyKey: key(), username: uname('acct'), displayName: 'The Accountant', email: 'books@accountants.example',
    })).userId;
    inB = (await h.callerFor(ownerB).admin.users.create({
      idempotencyKey: key(), username: uname('acct'), displayName: 'The Accountant', email: 'books@accountants.example',
    })).userId;
  });

  it('both tenants link the SAME identity — and neither response nor audit says it already existed (D4 rule 1)', async () => {
    expect((await subjectOf(tenantA, inA)).subject_ref).toBe(accountant);
    expect((await subjectOf(tenantB, inB)).subject_ref).toBe(accountant);
    // A brand-new person's response has exactly the same shape.
    const fresh = await h.callerFor(ownerB).admin.users.create({
      idempotencyKey: key(), username: uname('fresh'), displayName: 'Fresh', email: `fresh-${uuidv7()}@example.com`,
    });
    // setupLink is ALWAYS null for an email identity (D4: its set-up code goes
    // only to the mailbox), so the shape is identical whoever the person is.
    expect(Object.keys(fresh).sort()).toEqual(['setupLink', 'userId']);
    expect(fresh.setupLink).toBeNull();
    const audits = await h.db.withTenant(tenantB, async (tx) =>
      (await tx.query<{ after: Record<string, unknown> }>(
        `select after from app.identity_event where action = 'user.create' and subject_id = any($1::uuid[])`,
        [[inB, fresh.userId]],
      )).rows.map((r) => Object.keys(r.after).sort()),
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]).toEqual(audits[1]);
  });

  it('ISOLATION: each tenant sees only its own user row — never the other tenant\'s row, name or email', async () => {
    const listA = await h.callerFor(ownerA).admin.users.list();
    const listB = await h.callerFor(ownerB).admin.users.list();
    expect(listA.some((u) => u.id === inA)).toBe(true); // positive control
    expect(listA.some((u) => u.id === inB)).toBe(false);
    expect(listB.some((u) => u.id === inA)).toBe(false);
    expect(listB.find((u) => u.id === inB)?.email).toBe('books@accountants.example');
    // Tenant A's own staff never appear in B, even by email.
    expect(listB.some((u) => u.email === 'ama@example.com')).toBe(false);
  });

  it('disabling in A while B still has them ACTIVE leaves the identity alone (D4 rule 2)', async () => {
    await h.callerFor(ownerA).admin.users.setStatus({ idempotencyKey: key(), userId: inA, status: 'DISABLED', reason: 'engagement ended' });
    expect(idp.stateOf(accountant)).toBe('active');
    expect(events.at(-1)).toMatchObject({ op: 'status', tenantId: tenantA, outcome: 'kept_shared' });
  });

  it('when the LAST tenant disables them, the identity is deactivated at the IdP', async () => {
    await h.callerFor(ownerB).admin.users.setStatus({ idempotencyKey: key(), userId: inB, status: 'DISABLED', reason: 'engagement ended' });
    expect(idp.stateOf(accountant)).toBe('inactive');
  });

  it('re-enabling in ONE tenant does not reactivate an identity another tenant still holds', async () => {
    await h.callerFor(ownerA).admin.users.setStatus({ idempotencyKey: key(), userId: inA, status: 'ACTIVE', reason: 'new engagement' });
    expect(idp.stateOf(accountant)).toBe('inactive');
    expect(events.at(-1)).toMatchObject({ outcome: 'kept_shared' });
  });

  it('the setStatus response is identical whatever happened at the IdP', async () => {
    const r = await h.callerFor(ownerB).admin.users.setStatus({ idempotencyKey: key(), userId: inB, status: 'ACTIVE', reason: 'back' });
    expect(r).toEqual({ userId: inB, status: 'ACTIVE' });
  });
});

describe('a person in one tenant only', () => {
  it('disable deactivates the identity; enable reactivates it', async () => {
    const { userId } = await h.callerFor(ownerA).admin.users.create({
      idempotencyKey: key(), username: uname('solo'), displayName: 'Solo', email: `solo-${uuidv7()}@example.com`,
    });
    const subject = (await subjectOf(tenantA, userId)).subject_ref;
    idp.completeInvite(subject);
    await h.callerFor(ownerA).admin.users.setStatus({ idempotencyKey: key(), userId, status: 'DISABLED', reason: 'left' });
    expect(idp.stateOf(subject)).toBe('inactive');
    await h.callerFor(ownerA).admin.users.setStatus({ idempotencyKey: key(), userId, status: 'ACTIVE', reason: 'returned' });
    expect(idp.stateOf(subject)).toBe('active');
  });

  it('an IdP outage on disable still removes tenant access — the IdP is defence in depth, not the control', async () => {
    const { userId } = await h.callerFor(ownerA).admin.users.create({ idempotencyKey: key(), username: uname('out'), displayName: 'Out' });
    idp.setUnavailable(true);
    try {
      await h.callerFor(ownerA).admin.users.setStatus({ idempotencyKey: key(), userId, status: 'DISABLED', reason: 'left' });
    } finally {
      idp.setUnavailable(false);
    }
    const status = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ status: string }>(`select status from app.user_account where id = $1`, [userId])).rows[0]!.status,
    );
    expect(status).toBe('DISABLED');
    expect(events.at(-1)).toMatchObject({ op: 'status', outcome: 'failed' });
  });
});

describe('platform.subject_held_elsewhere', () => {
  it('refuses to answer without a tenant context — it never becomes a cross-tenant index', async () => {
    await expect(
      h.db.asAdmin((tx) => tx.query(`select platform.subject_held_elsewhere('x', 'y', true)`)),
    ).rejects.toThrow(/no tenant context/);
  });

  it('IdP events carry no email or name', () => {
    for (const e of events) {
      expect(JSON.stringify(e)).not.toMatch(/@|Accountant|Owusu/);
    }
  });
});
