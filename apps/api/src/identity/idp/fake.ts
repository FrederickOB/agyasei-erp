/**
 * An in-memory IdP admin surface for tests and the dev stack. It reproduces
 * the behaviour the platform depends on — usernames unique, emails NOT
 * unique, `findByEmail` case-insensitive and scoped to humans, deactivation
 * idempotent — and records what it was asked to do so a test can assert that
 * an invitation went to the MAILBOX and nowhere else.
 *
 * Refused when NODE_ENV=production (./config.ts).
 */
import { uuidv7 } from '@erp/db';
import { isPlaceholderEmail, placeholderEmail } from './link.js';
import {
  IdpConflict,
  IdpRefused,
  IdpUnavailable,
  type CreateHumanInput,
  type IdpAdminClient,
  type IdpUser,
  type IdpUserState,
} from './types.js';

interface FakeRecord {
  subject: string;
  username: string;
  displayName: string;
  email: string;
  emailVerified: boolean;
  hasPassword: boolean;
  state: IdpUserState;
}

export interface FakeIdp extends IdpAdminClient {
  /** Invitations "emailed", in order: the subject and the address it went to. */
  readonly invites: { subject: string; email: string }[];
  /** One-time set-up links handed back (tenant-local identities only), in order. */
  readonly setupLinks: { subject: string; url: string }[];
  /** Test setup: a person who already exists at the IdP. */
  seed(user: { email: string | null; emailVerified: boolean; hasPassword: boolean; username?: string; state?: IdpUserState }): IdpUser;
  /** The person completed their invitation: email proven, password chosen. */
  completeInvite(subject: string): void;
  /** Make every call fail, as an unreachable IdP would. */
  setUnavailable(down: boolean): void;
  stateOf(subject: string): IdpUserState | undefined;
  readonly calls: string[];
}

export function createFakeIdp(issuer = 'https://idp.fake.test'): FakeIdp {
  const users = new Map<string, FakeRecord>();
  const invites: { subject: string; email: string }[] = [];
  const setupLinks: { subject: string; url: string }[] = [];
  const calls: string[] = [];
  let down = false;

  const view = (r: FakeRecord): IdpUser => ({
    subject: r.subject,
    state: r.state,
    email: r.email,
    emailVerified: r.emailVerified,
    hasPassword: r.hasPassword,
  });
  const guard = (op: string): void => {
    calls.push(op);
    if (down) throw new IdpUnavailable(`fake IdP unavailable (${op})`, 503);
  };
  const must = (subject: string): FakeRecord => {
    const r = users.get(subject);
    if (!r) throw new IdpUnavailable('no such user', 404);
    return r;
  };
  const insert = (r: Omit<FakeRecord, 'subject'>): FakeRecord => {
    for (const u of users.values()) {
      if (u.username.toLowerCase() === r.username.toLowerCase()) throw new IdpConflict('username taken');
    }
    // Zitadel subjects are opaque numeric strings; the shape does not matter here.
    const rec = { ...r, subject: `fake-${uuidv7()}` };
    users.set(rec.subject, rec);
    return rec;
  };

  return {
    issuer,
    invites,
    setupLinks,
    calls,
    setUnavailable(v) {
      down = v;
    },
    stateOf: (s) => users.get(s)?.state,
    seed(u) {
      const email = u.email ?? placeholderEmail();
      return view(
        insert({
          username: u.username ?? email,
          displayName: 'Seeded',
          email,
          emailVerified: u.emailVerified,
          hasPassword: u.hasPassword,
          state: u.state ?? (u.hasPassword ? 'active' : 'initial'),
        }),
      );
    },
    completeInvite(subject) {
      const r = must(subject);
      r.emailVerified = true;
      r.hasPassword = true;
      if (r.state === 'initial') r.state = 'active';
    },
    async findByEmail(email) {
      guard('findByEmail');
      const want = email.toLowerCase();
      return [...users.values()].filter((u) => u.email.toLowerCase() === want).map(view);
    },
    async findByUsername(username) {
      guard('findByUsername');
      const r = [...users.values()].find((u) => u.username.toLowerCase() === username.toLowerCase());
      return r ? view(r) : null;
    },
    async getUser(subject) {
      guard('getUser');
      const r = users.get(subject);
      return r ? view(r) : null;
    },
    async createHuman(input: CreateHumanInput) {
      guard('createHuman');
      return view(
        insert({
          username: input.username,
          displayName: input.displayName,
          email: input.email ?? placeholderEmail(),
          emailVerified: false,
          hasPassword: false,
          state: 'initial',
        }),
      );
    },
    async sendInvite(subject) {
      guard('sendInvite');
      const r = must(subject);
      invites.push({ subject, email: r.email });
    },
    async issueSetupLink(subject) {
      guard('issueSetupLink');
      const r = must(subject);
      if (!isPlaceholderEmail(r.email)) {
        throw new IdpRefused('a person with an email sets up from the invitation sent to their mailbox');
      }
      const url = `${issuer}/ui/login/user/invite?userID=${encodeURIComponent(subject)}&code=fake-${uuidv7()}`;
      setupLinks.push({ subject, url });
      return url;
    },
    async deactivate(subject) {
      guard('deactivate');
      must(subject).state = 'inactive';
    },
    async reactivate(subject) {
      guard('reactivate');
      const r = must(subject);
      if (r.state === 'inactive') r.state = r.hasPassword ? 'active' : 'initial';
    },
  };
}
