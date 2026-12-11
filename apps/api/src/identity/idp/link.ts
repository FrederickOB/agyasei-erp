/**
 * Which IdP identity does a NEW tenant user sign in as? (D4,
 * docs/proposals/onboarding-iam-operator.md §1.)
 *
 * Two kinds of identity, and the difference is the security argument:
 *
 *  - WITH an email → an identity that may be SHARED across tenants (an outside
 *    accountant, an owner of two businesses). Safe to share only because its
 *    password can be set by NOBODY but the mailbox owner: the IdP emails the
 *    invitation, the platform never sees the code. So we link to an existing
 *    identity only when its email is VERIFIED — or when it has never had a
 *    password set by anyone, in which case the invitation is sent again and
 *    only the mailbox can complete it. An unverified identity that already
 *    HAS a password is someone's squat on that address: refused.
 *
 *  - WITHOUT an email (common at a counter) → an identity that belongs to
 *    THIS tenant alone: a tenant-qualified username and an RFC 2606 `.invalid`
 *    placeholder address that `findByEmail` can never match. Its one-time
 *    set-up link is handed over in person by an administrator (PR C), which is
 *    acceptable precisely because no other tenant can ever link to it.
 *
 * Every refusal and every IdP failure surfaces as the SAME `IdpLinkFailed`
 * with the same message, so a tenant cannot tell "that email is squatted" or
 * "that email exists twice" from "the IdP is down" (D4 rule 1).
 */
import { createHash } from 'node:crypto';
import { uuidv7 } from '@erp/db';
import { IdpConflict, type IdpAdminClient, type IdpUser } from './types.js';

/** The one message a tenant ever sees when linking fails, whatever the cause. */
export const IDP_LINK_FAILED_MESSAGE =
  'sign-in could not be set up for this person right now — try again, or contact support if it keeps happening';

export type LinkOutcome =
  /** An existing, verified identity: they sign in with what they already have. */
  | 'existing'
  /** An existing identity nobody has finished setting up: invitation re-sent to the mailbox. */
  | 'pending_reinvited'
  /** A new email identity: invitation sent to the mailbox. */
  | 'created_invited'
  /** A tenant-local identity with no email: set-up link to be handed over in person. */
  | 'created_local';

export class IdpLinkFailed extends Error {
  constructor(readonly cause_: 'ambiguous' | 'squatted' | 'unavailable' | 'conflict') {
    super(IDP_LINK_FAILED_MESSAGE);
    this.name = 'IdpLinkFailed';
  }
}

export interface LinkRequest {
  /** The tenant — only to qualify a tenant-local username. */
  readonly tenantId: string;
  /** The tenant-side username, already validated. */
  readonly username: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly phone: string | null;
}

export interface LinkResult {
  readonly subject: string;
  /**
   * For server logs and tests ONLY. Never returned to a client, never written
   * to the tenant's audit trail — it would reveal whether a person exists
   * elsewhere on the platform (D4 rule 1).
   */
  readonly outcome: LinkOutcome;
}

/**
 * A stable, non-reversible code for the tenant, so a tenant-local login name
 * is `kofi.k7m2q9ab` rather than exposing the tenant id or slug at the IdP.
 * 40 bits of SHA-256 in Crockford base32. Uniqueness is NOT what keeps two
 * tenants apart — the IdP refuses a duplicate username, and a tenant-local
 * identity is never adopted on a clash (see createOrAdopt) — the length only
 * makes such a refusal vanishingly rare.
 */
export function tenantLoginSuffix(tenantId: string): string {
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
  const digest = createHash('sha256').update(`erp-tenant-login:${tenantId}`).digest();
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[digest[i]! & 31];
  return out;
}

/** The placeholder address of a person with no email. Never routes (RFC 2606). */
export function placeholderEmail(): string {
  return `no-email-${uuidv7()}@users.invalid`;
}

export function isPlaceholderEmail(email: string | null): boolean {
  return email !== null && /\.invalid$/i.test(email);
}

function splitName(displayName: string): { givenName: string; familyName: string } {
  const parts = displayName.trim().split(/\s+/);
  if (parts.length === 1) return { givenName: parts[0]!, familyName: parts[0]! };
  return { givenName: parts.slice(0, -1).join(' '), familyName: parts[parts.length - 1]! };
}

export async function linkOrCreateIdentity(idp: IdpAdminClient, req: LinkRequest): Promise<LinkResult> {
  const names = splitName(req.displayName);
  try {
    if (req.email !== null) {
      const email = req.email.toLowerCase();
      const matches = (await idp.findByEmail(email)).filter((u) => !isPlaceholderEmail(u.email));
      const verified = matches.filter((u) => u.emailVerified);
      if (verified.length > 1) throw new IdpLinkFailed('ambiguous');
      if (verified.length === 1) return { subject: verified[0]!.subject, outcome: 'existing' };
      if (matches.length > 1) throw new IdpLinkFailed('ambiguous');
      if (matches.length === 1) {
        const pending = matches[0]!;
        // Unverified AND a password already set: somebody other than the
        // mailbox owner chose that password. Never link a tenant to it.
        if (pending.hasPassword) throw new IdpLinkFailed('squatted');
        await idp.sendInvite(pending.subject);
        return { subject: pending.subject, outcome: 'pending_reinvited' };
      }
      const created = await createOrAdopt(idp, {
        username: email,
        ...names,
        displayName: req.displayName,
        email,
        phone: req.phone,
      });
      await idp.sendInvite(created.subject);
      return { subject: created.subject, outcome: 'created_invited' };
    }

    // No email: a tenant-local identity.
    const username = `${req.username.toLowerCase()}.${tenantLoginSuffix(req.tenantId)}`;
    const created = await createOrAdopt(idp, {
      username,
      ...names,
      displayName: req.displayName,
      email: null,
      phone: req.phone,
    });
    return { subject: created.subject, outcome: 'created_local' };
  } catch (err) {
    if (err instanceof IdpLinkFailed) throw err;
    throw new IdpLinkFailed(err instanceof IdpConflict ? 'conflict' : 'unavailable');
  }
}

/**
 * Create the user. On a username conflict, adopt the existing one ONLY for an
 * EMAIL identity that nobody has set up: whoever made it, only the mailbox
 * owner can ever complete it, so adopting it (a retry of this very request,
 * typically) hands nobody anything.
 *
 * A TENANT-LOCAL identity is never adopted. Its set-up link is handed over by
 * an administrator, so adopting one made by another tenant would let that
 * tenant's administrator complete an account this tenant then trusts. A clash
 * there is refused, and the administrator picks another username.
 */
async function createOrAdopt(
  idp: IdpAdminClient,
  input: Parameters<IdpAdminClient['createHuman']>[0],
): Promise<IdpUser> {
  try {
    return await idp.createHuman(input);
  } catch (err) {
    if (!(err instanceof IdpConflict) || input.email === null) throw err;
    const existing = await idp.findByUsername(input.username);
    if (!existing || existing.hasPassword || existing.emailVerified) throw err;
    if (existing.email !== input.email) throw err;
    return existing;
  }
}
