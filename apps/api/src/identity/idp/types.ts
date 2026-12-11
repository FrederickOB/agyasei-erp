/**
 * The identity provider's ADMIN surface, provider-generic (ADR-0003 A4).
 *
 * Sign-in stays a plain OIDC relying-party flow against the IdP's HOSTED page
 * (decision D1, docs/proposals/onboarding-iam-operator.md): nothing here ever
 * sees a password, a TOTP seed or a recovery code. This interface only
 * creates, finds, deactivates and invites people, so an administrator never
 * has to paste a `sub` in by hand.
 *
 * Implementations: `ZitadelIdp` (UserService v2) and `FakeIdp` (in memory,
 * for every test suite and the dev stack).
 *
 * WHAT THE PLATFORM NEVER DOES WITH IT (D4):
 *   - it never returns to a tenant whether a person already existed;
 *   - it never edits a person's email or password on a tenant's behalf;
 *   - it deactivates a subject only when no OTHER tenant has them active.
 */

export type IdpUserState = 'active' | 'inactive' | 'locked' | 'initial';

export interface IdpUser {
  /** The IdP's `sub` — what its id_tokens carry. */
  readonly subject: string;
  readonly state: IdpUserState;
  /** Lower-cased. Absent for a person with no email (D4 rule 4). */
  readonly email: string | null;
  readonly emailVerified: boolean;
  /** A password has been set at some point (by anyone). */
  readonly hasPassword: boolean;
}

export interface CreateHumanInput {
  /** The login name a person types on the hosted page. Unique at the IdP. */
  readonly username: string;
  readonly givenName: string;
  readonly familyName: string;
  readonly displayName: string;
  /**
   * A real, lower-cased address — or null for a person with no email, who
   * gets an identity that belongs to ONE tenant and is never found by
   * `findByEmail` (D4 rule 4).
   */
  readonly email: string | null;
  readonly phone?: string | null | undefined;
}

export class IdpUnavailable extends Error {
  /** Never carries a request or response body — they hold personal data. */
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'IdpUnavailable';
  }
}

export interface IdpAdminClient {
  /** The issuer the IdP's id_tokens carry in `iss` — what user_account.subject_issuer stores. */
  readonly issuer: string;
  /** Every human user in our organisation with this email, verified or not. */
  findByEmail(email: string): Promise<readonly IdpUser[]>;
  /** By exact username, or null. */
  findByUsername(username: string): Promise<IdpUser | null>;
  getUser(subject: string): Promise<IdpUser | null>;
  /** Create a human user. Throws `IdpConflict` when the username is taken. */
  createHuman(input: CreateHumanInput): Promise<IdpUser>;
  /**
   * Ask the IdP to email this person an invitation: verify the address and
   * set a password on the IdP's own (hosted) page. The code goes to the
   * mailbox — the platform never sees it, so no tenant administrator can
   * complete someone else's account (D4 rule 4).
   */
  sendInvite(subject: string): Promise<void>;
  /**
   * A ONE-TIME set-up link on the IdP's own hosted page, for a person with NO
   * email (a tenant-local identity, D4 rule 4). The platform sees this code,
   * which is exactly why it exists only for an identity no other tenant can
   * ever link to: implementations REFUSE (`IdpRefused`) an identity with a
   * real address — that person's code goes only to their mailbox. Issuing a
   * new code invalidates the previous one.
   */
  issueSetupLink(subject: string): Promise<string>;
  /** Idempotent: a no-op on an already-inactive user. */
  deactivate(subject: string): Promise<void>;
  /** Idempotent: a no-op on an already-active user. */
  reactivate(subject: string): Promise<void>;
}

/** The IdP adapter declined an act the platform's rules forbid. Never a body. */
export class IdpRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdpRefused';
  }
}

export class IdpConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdpConflict';
  }
}
