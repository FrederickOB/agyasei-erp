/**
 * Account invites (0036; docs/proposals/onboarding-iam-operator.md §2, PR C).
 *
 * A token is 32 bytes from the CSPRNG, base64url (43 characters). It is shown
 * ONCE — in the operator console, or on the administrator's screen — and only
 * SHA-256 of it is stored. It lives at most 72 hours and is single use.
 *
 *   tenant_owner  the onboarding link (`/onboard?token=…`). Enrols the
 *                 tenant's FIRST device, in place of an enrolment code. The
 *                 owner's password and second factor are set on the IdP's
 *                 hosted page (D1 = B) — never through us.
 *   staff         the set-up link (`/invite?token=…`) for a person with NO
 *                 email. Accepting it asks the IdP for a one-time set-up link
 *                 for that person's tenant-local identity. A person WITH an
 *                 email never gets one: their set-up code goes only to their
 *                 mailbox (link.ts, D4 rule 4).
 *
 * Both are written INSIDE the tenant's own RLS context (withTenant), on a
 * SERVER-origin write_log marker, with an identity_event audit row. The
 * pre-tenant route is published through platform.publish_account_invite,
 * exactly as an enrolment code is.
 */
import { createHash, randomBytes } from 'node:crypto';
import { uuidv7, type HlcClock } from '@erp/db';
import type { Queryable } from '../db.js';
import { recordIdentityEvent, serverWrite } from './audit.js';

export const INVITE_TTL_S = 72 * 60 * 60;
/** 32 bytes, base64url, no padding. */
export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): Buffer {
  return createHash('sha256').update(`erp-account-invite:${token}`, 'utf8').digest();
}

/** `a…@example.com` — enough for a person to recognise their own address. */
export function maskEmail(email: string | null): string | null {
  if (!email || /\.invalid$/i.test(email)) return null;
  const at = email.indexOf('@');
  if (at < 1) return null;
  return `${email[0]}…${email.slice(at)}`;
}

export type InviteIssuer =
  | { readonly kind: 'operator'; readonly ref: string }
  | { readonly kind: 'user'; readonly ref: string };

export interface IssuedInvite {
  readonly inviteId: string;
  /** Exists only here. Only its hash is stored. */
  readonly token: string;
  readonly expiresAt: string;
}

export class InviteRefused extends Error {
  constructor(
    readonly reason: 'DEVICE_EXISTS' | 'NOT_IN_TENANT_CONTEXT' | 'NO_SUCH_USER' | 'BAD_LOCATION',
    message: string,
  ) {
    super(`${reason}: ${message}`);
    this.name = 'InviteRefused';
  }
}

async function assertContext(tx: Queryable, tenantId: string): Promise<void> {
  const ctx = await tx.query<{ tenant: string | null }>(`select app.current_tenant()::text as tenant`);
  if (ctx.rows[0]?.tenant !== tenantId) {
    throw new InviteRefused('NOT_IN_TENANT_CONTEXT', 'run inside the tenant’s own RLS context (withTenant)');
  }
}

async function insertInvite(
  tx: Queryable,
  clock: HlcClock,
  row: {
    tenantId: string;
    writeId: string;
    purpose: 'tenant_owner' | 'staff';
    userId: string;
    device: { label: string; formFactor: string; locationId: string | null } | null;
    issuedBy: InviteIssuer;
  },
): Promise<IssuedInvite> {
  const token = generateInviteToken();
  const tokenHash = hashInviteToken(token);
  const inviteId = uuidv7();
  const r = await tx.query<{ expires_at: string }>(
    `insert into app.account_invite
       (tenant_id, id, write_id, hlc, token_hash, purpose, user_id,
        device_label, device_form_factor, device_location_id,
        issued_by_kind, issued_by_ref, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
             transaction_timestamp() + ($13 || ' seconds')::interval)
     returning expires_at::text`,
    [
      row.tenantId, inviteId, row.writeId, clock.next(), tokenHash, row.purpose, row.userId,
      row.device?.label ?? null, row.device?.formFactor ?? null, row.device?.locationId ?? null,
      row.issuedBy.kind, row.issuedBy.ref, String(INVITE_TTL_S),
    ],
  );
  await tx.query(`select platform.publish_account_invite($1, $2)`, [tokenHash, inviteId]);
  return { inviteId, token, expiresAt: r.rows[0]!.expires_at };
}

/**
 * The owner's onboarding link. Any earlier live owner link is SUPERSEDED, so
 * there is one at a time (and a unique index says so too). Refused once the
 * tenant has any device — the trigger refuses it as well, so a caller that
 * skipped this check still cannot issue one.
 */
export async function issueOwnerInvite(
  tx: Queryable,
  clock: HlcClock,
  input: {
    tenantId: string;
    userId: string;
    device: { label: string; formFactor: 'tablet' | 'phone' | 'laptop'; locationId: string | null };
    issuedBy: InviteIssuer;
  },
): Promise<IssuedInvite> {
  await assertContext(tx, input.tenantId);
  const devices = await tx.query<{ n: string }>(`select count(*)::text as n from app.device`);
  if (Number(devices.rows[0]?.n ?? '0') > 0) {
    throw new InviteRefused('DEVICE_EXISTS', 'this business already has an enrolled device; add devices from the Devices screen');
  }
  const user = await tx.query(`select 1 from app.user_account where id = $1 and deleted_at is null`, [input.userId]);
  if (user.rows.length === 0) throw new InviteRefused('NO_SUCH_USER', 'no such user in this business');
  if (input.device.locationId !== null) {
    const loc = await tx.query<{ kind: string }>(
      `select kind from app.location where id = $1 and deleted_at is null and is_active`,
      [input.device.locationId],
    );
    if (!loc.rows[0] || loc.rows[0].kind === 'TRANSIT') {
      throw new InviteRefused('BAD_LOCATION', 'the first device must be homed at an active, non-transit location');
    }
  }

  const writeId = await serverWrite(tx, clock, { tenantId: input.tenantId, op: 'onboarding.owner_invite', userId: input.userId });
  const superseded = await tx.query<{ id: string }>(
    `update app.account_invite
        set consumed_at = transaction_timestamp(), outcome = 'superseded', updated_at = transaction_timestamp()
      where purpose = 'tenant_owner' and consumed_at is null
      returning id`,
  );
  const issued = await insertInvite(tx, clock, {
    tenantId: input.tenantId,
    writeId,
    purpose: 'tenant_owner',
    userId: input.userId,
    device: input.device,
    issuedBy: input.issuedBy,
  });
  await recordIdentityEvent(tx, clock, {
    tenantId: input.tenantId,
    writeId,
    eventClass: 'write',
    actorKind: input.issuedBy.kind === 'user' ? 'user' : 'system',
    actorUserId: input.issuedBy.kind === 'user' ? input.issuedBy.ref : null,
    action: 'account_invite.issue',
    subjectTable: 'account_invite',
    subjectId: issued.inviteId,
    after: {
      purpose: 'tenant_owner',
      userId: input.userId,
      label: input.device.label,
      formFactor: input.device.formFactor,
      locationId: input.device.locationId,
      expiresAt: issued.expiresAt,
      superseded: superseded.rows.map((r) => r.id),
    },
  });
  return issued;
}

/**
 * A staff set-up link for a person with no email. One live link per person;
 * an earlier one is superseded. The caller has already checked that the
 * person has never signed in and that their identity is tenant-local.
 */
export async function issueStaffInvite(
  tx: Queryable,
  clock: HlcClock,
  input: { tenantId: string; userId: string; issuedBy: InviteIssuer; writeId?: string },
): Promise<IssuedInvite> {
  await assertContext(tx, input.tenantId);
  const writeId =
    input.writeId ?? (await serverWrite(tx, clock, { tenantId: input.tenantId, op: 'account_invite.staff', userId: input.userId }));
  const superseded = await tx.query<{ id: string }>(
    `update app.account_invite
        set consumed_at = transaction_timestamp(), outcome = 'superseded', updated_at = transaction_timestamp()
      where purpose = 'staff' and user_id = $1 and consumed_at is null
      returning id`,
    [input.userId],
  );
  const issued = await insertInvite(tx, clock, {
    tenantId: input.tenantId,
    writeId,
    purpose: 'staff',
    userId: input.userId,
    device: null,
    issuedBy: input.issuedBy,
  });
  await recordIdentityEvent(tx, clock, {
    tenantId: input.tenantId,
    writeId,
    eventClass: 'write',
    actorKind: input.issuedBy.kind === 'user' ? 'user' : 'system',
    actorUserId: input.issuedBy.kind === 'user' ? input.issuedBy.ref : null,
    action: 'account_invite.issue',
    subjectTable: 'account_invite',
    subjectId: issued.inviteId,
    after: { purpose: 'staff', userId: input.userId, expiresAt: issued.expiresAt, superseded: superseded.rows.map((r) => r.id) },
  });
  return issued;
}

/** The live/used/expired state of one invite row, read under its tenant's RLS. */
export interface InviteRow {
  readonly id: string;
  readonly purpose: 'tenant_owner' | 'staff';
  readonly user_id: string;
  readonly device_label: string | null;
  readonly device_form_factor: 'tablet' | 'phone' | 'laptop' | null;
  readonly device_location_id: string | null;
  readonly expired: boolean;
  readonly consumed: boolean;
  readonly outcome: string | null;
  readonly expires_at: string;
}

export async function loadInvite(tx: Queryable, inviteId: string, tokenHash: Buffer): Promise<InviteRow | undefined> {
  const r = await tx.query<InviteRow>(
    `select id, purpose, user_id, device_label, device_form_factor, device_location_id,
            (expires_at <= transaction_timestamp()) as expired,
            (consumed_at is not null) as consumed, outcome, expires_at::text
       from app.account_invite
      where id = $1 and token_hash = $2`,
    [inviteId, tokenHash],
  );
  return r.rows[0];
}
