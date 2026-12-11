/**
 * Which IdP identity a new tenant user is linked to (D4,
 * docs/proposals/onboarding-iam-operator.md §1). Pure policy against the fake
 * IdP — the router tests (idp-admin.test.ts) cover the same rules across two
 * real tenants.
 */
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@erp/db';
import { createFakeIdp } from '../src/identity/idp/fake.js';
import {
  IDP_LINK_FAILED_MESSAGE,
  IdpLinkFailed,
  isPlaceholderEmail,
  linkOrCreateIdentity,
  tenantLoginSuffix,
} from '../src/identity/idp/link.js';

const tenantA = uuidv7();
const req = (over: Partial<Parameters<typeof linkOrCreateIdentity>[1]> = {}) => ({
  tenantId: tenantA,
  username: 'kofi',
  displayName: 'Kofi Mensah',
  email: 'kofi@example.com' as string | null,
  phone: null,
  ...over,
});

describe('a person WITH an email', () => {
  it('new address: an identity is created and the invitation goes to that mailbox — nowhere else', async () => {
    const idp = createFakeIdp();
    const r = await linkOrCreateIdentity(idp, req());
    expect(r.outcome).toBe('created_invited');
    expect(idp.invites).toEqual([{ subject: r.subject, email: 'kofi@example.com' }]);
  });

  it('an existing VERIFIED identity is linked as it is: nothing created, nothing sent', async () => {
    const idp = createFakeIdp();
    const existing = idp.seed({ email: 'acc@example.com', emailVerified: true, hasPassword: true });
    const r = await linkOrCreateIdentity(idp, req({ email: 'ACC@example.com' }));
    expect(r).toEqual({ subject: existing.subject, outcome: 'existing' });
    expect(idp.calls).not.toContain('createHuman');
    expect(idp.invites).toHaveLength(0);
  });

  it('an unfinished identity (never verified, no password) is linked and the invitation re-sent to the mailbox', async () => {
    const idp = createFakeIdp();
    const pending = idp.seed({ email: 'new@example.com', emailVerified: false, hasPassword: false });
    const r = await linkOrCreateIdentity(idp, req({ email: 'new@example.com' }));
    expect(r).toEqual({ subject: pending.subject, outcome: 'pending_reinvited' });
    expect(idp.invites).toEqual([{ subject: pending.subject, email: 'new@example.com' }]);
  });

  it('REFUSES an unverified identity that already has a password: someone other than the mailbox chose it', async () => {
    const idp = createFakeIdp();
    idp.seed({ email: 'victim@example.com', emailVerified: false, hasPassword: true });
    const err = await linkOrCreateIdentity(idp, req({ email: 'victim@example.com' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdpLinkFailed);
    expect((err as IdpLinkFailed).cause_).toBe('squatted');
    expect(idp.invites).toHaveLength(0);
  });

  it('refuses when two verified identities share the address', async () => {
    const idp = createFakeIdp();
    idp.seed({ email: 'twin@example.com', emailVerified: true, hasPassword: true, username: 'twin-1' });
    idp.seed({ email: 'twin@example.com', emailVerified: true, hasPassword: true, username: 'twin-2' });
    await expect(linkOrCreateIdentity(idp, req({ email: 'twin@example.com' }))).rejects.toMatchObject({ cause_: 'ambiguous' });
  });

  it('every refusal and every outage carries the SAME message (D4 rule 1: nothing to tell apart)', async () => {
    const squat = createFakeIdp();
    squat.seed({ email: 'x@example.com', emailVerified: false, hasPassword: true });
    const down = createFakeIdp();
    down.setUnavailable(true);
    const twin = createFakeIdp();
    twin.seed({ email: 'x@example.com', emailVerified: true, hasPassword: true, username: 'a' });
    twin.seed({ email: 'x@example.com', emailVerified: true, hasPassword: true, username: 'b' });
    const messages = await Promise.all(
      [squat, down, twin].map((idp) =>
        linkOrCreateIdentity(idp, req({ email: 'x@example.com' })).then(
          () => 'resolved',
          (e: Error) => e.message,
        ),
      ),
    );
    expect(new Set(messages)).toEqual(new Set([IDP_LINK_FAILED_MESSAGE]));
  });

  it('a retry after the create succeeded but the caller failed adopts the same unfinished identity', async () => {
    const idp = createFakeIdp();
    const first = await linkOrCreateIdentity(idp, req({ email: 'retry@example.com' }));
    const second = await linkOrCreateIdentity(idp, req({ email: 'retry@example.com' }));
    expect(second.subject).toBe(first.subject);
    expect(second.outcome).toBe('pending_reinvited');
  });
});

describe('a person WITHOUT an email (D4 rule 4)', () => {
  it('gets a tenant-qualified login, a placeholder address that never routes, and no invitation', async () => {
    const idp = createFakeIdp();
    const r = await linkOrCreateIdentity(idp, req({ email: null }));
    expect(r.outcome).toBe('created_local');
    const u = await idp.findByUsername(`kofi.${tenantLoginSuffix(tenantA)}`);
    expect(u?.subject).toBe(r.subject);
    expect(isPlaceholderEmail(u!.email)).toBe(true);
    expect(idp.invites).toHaveLength(0);
  });

  it('can never be found by an email lookup, so no other tenant can link to it', async () => {
    const idp = createFakeIdp();
    const local = await linkOrCreateIdentity(idp, req({ email: null }));
    const user = await idp.getUser(local.subject);
    // Even someone who learned the placeholder address cannot link to it.
    const viaPlaceholder = await linkOrCreateIdentity(idp, req({ tenantId: uuidv7(), email: user!.email }));
    expect(viaPlaceholder.subject).not.toBe(local.subject);
  });

  it('is NEVER adopted on a username clash — another tenant\'s administrator could hold its set-up link', async () => {
    const idp = createFakeIdp();
    idp.seed({ email: null, emailVerified: false, hasPassword: false, username: `kofi.${tenantLoginSuffix(tenantA)}` });
    await expect(linkOrCreateIdentity(idp, req({ email: null }))).rejects.toMatchObject({ cause_: 'conflict' });
  });

  it('tenant login suffixes differ between tenants and are stable within one', () => {
    const t = uuidv7();
    expect(tenantLoginSuffix(t)).toBe(tenantLoginSuffix(t));
    expect(tenantLoginSuffix(t)).not.toBe(tenantLoginSuffix(uuidv7()));
    expect(tenantLoginSuffix(t)).toMatch(/^[0-9a-hjkmnp-tv-z]{8}$/);
  });
});
