/**
 * Zitadel's UserService v2 behind `IdpAdminClient` (ADR-0003 A4).
 *
 * The service user needs ORG_USER_MANAGER on the organisation people are
 * created in — and nothing more. In particular it does NOT hold
 * IAM_LOGIN_CLIENT: sign-in runs on Zitadel's hosted page (decision D1), so
 * this credential cannot create a session for anyone.
 *
 * Credentials (server-only, ./config.ts): a personal access token, or a
 * service-account key JSON exchanged for an access token by the JWT profile
 * grant (RFC 7523). Neither is ever logged, and neither is a request body
 * or response body: every error raised here carries an HTTP status and a
 * fixed message, because Zitadel's bodies echo names and addresses.
 */
import { SignJWT, importPKCS8 } from 'jose';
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

export type ZitadelCredential =
  | { kind: 'pat'; token: string }
  | { kind: 'key'; keyId: string; userId: string; privateKeyPem: string };

export interface ZitadelOptions {
  /** The issuer — `iss` on Zitadel's id_tokens, and the JWT-profile audience. */
  readonly issuer: string;
  /**
   * The namespace subjects are recorded under (OIDC_SUBJECT_ISSUER). Defaults
   * to `issuer`; differs only after the instance moved to a custom domain.
   */
  readonly subjectIssuer?: string | undefined;
  /** Base URL of the API. Defaults to the issuer (Zitadel Cloud serves both). */
  readonly apiUrl?: string | undefined;
  /** Organisation people are created in and searched within. */
  readonly orgId: string;
  readonly credential: ZitadelCredential;
  /** The name Zitadel puts in invitation emails. */
  readonly applicationName: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

const STATE: Record<string, IdpUserState> = {
  USER_STATE_ACTIVE: 'active',
  USER_STATE_INACTIVE: 'inactive',
  USER_STATE_LOCKED: 'locked',
  USER_STATE_INITIAL: 'initial',
};

interface ZHuman {
  email?: { email?: string; isVerified?: boolean };
  passwordChanged?: string;
}
interface ZUser {
  userId?: string;
  state?: string;
  username?: string;
  human?: ZHuman;
}

/** Zitadel reports "never" as an absent field or the zero time. */
function hasPasswordFrom(changed: string | undefined): boolean {
  if (!changed) return false;
  const t = Date.parse(changed);
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1);
}

export function userFromZitadel(u: ZUser): IdpUser | null {
  if (!u.userId || !u.human) return null; // machine users are never people here
  const email = u.human.email?.email?.toLowerCase() ?? null;
  return {
    subject: u.userId,
    state: STATE[u.state ?? ''] ?? 'inactive', // an unknown or deleted state is never treated as usable
    email,
    emailVerified: email !== null && !isPlaceholderEmail(email) && u.human.email?.isVerified === true,
    hasPassword: hasPasswordFrom(u.human.passwordChanged),
  };
}

export function createZitadelIdp(opts: ZitadelOptions): IdpAdminClient {
  const base = (opts.apiUrl ?? opts.issuer).replace(/\/$/, '');
  const issuer = opts.issuer;
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  let cached: { token: string; expiresAtMs: number } | null = null;

  async function accessToken(): Promise<string> {
    if (opts.credential.kind === 'pat') return opts.credential.token;
    if (cached && cached.expiresAtMs - 60_000 > Date.now()) return cached.token;
    const cred = opts.credential;
    const key = await importPKCS8(cred.privateKeyPem, 'RS256');
    const assertion = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: cred.keyId })
      .setIssuer(cred.userId)
      .setSubject(cred.userId)
      .setAudience(issuer)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);
    const res = await fetchFn(`${issuer.replace(/\/$/, '')}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        scope: 'openid urn:zitadel:iam:org:project:id:zitadel:aud',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new IdpUnavailable('identity provider refused the service credential', res.status);
    const json = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof json.access_token !== 'string') throw new IdpUnavailable('identity provider issued no access token');
    const ttl = typeof json.expires_in === 'number' ? json.expires_in : 300;
    cached = { token: json.access_token, expiresAtMs: Date.now() + ttl * 1000 };
    return cached.token;
  }

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: T | null }> {
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${await accessToken()}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof IdpUnavailable) throw err;
      throw new IdpUnavailable('identity provider unreachable');
    }
    if (res.status === 404) return { status: 404, json: null };
    if (res.status === 409) throw new IdpConflict('identity provider reports the user already exists');
    if (!res.ok) throw new IdpUnavailable(`identity provider answered ${res.status}`, res.status);
    const text = await res.text();
    return { status: res.status, json: text.length > 0 ? (JSON.parse(text) as T) : null };
  }

  async function list(query: Record<string, unknown>): Promise<IdpUser[]> {
    const { json } = await call<{ result?: ZUser[] }>('POST', '/v2/users', {
      query: { limit: 20 },
      queries: [
        { typeQuery: { type: 'TYPE_HUMAN' } },
        { organizationIdQuery: { organizationId: opts.orgId } },
        query,
      ],
    });
    return (json?.result ?? []).map(userFromZitadel).filter((u): u is IdpUser => u !== null);
  }

  async function getUser(subject: string): Promise<IdpUser | null> {
    const { json } = await call<{ user?: ZUser }>('GET', `/v2/users/${encodeURIComponent(subject)}`);
    return json?.user ? userFromZitadel(json.user) : null;
  }

  return {
    issuer: opts.subjectIssuer ?? issuer,
    findByEmail: (email) =>
      list({ emailQuery: { emailAddress: email.toLowerCase(), method: 'TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE' } }),
    async findByUsername(username) {
      const found = await list({ userNameQuery: { userName: username, method: 'TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE' } });
      return found[0] ?? null;
    },
    getUser,
    async createHuman(input: CreateHumanInput) {
      const email = input.email ?? placeholderEmail();
      const { json } = await call<{ userId?: string }>('POST', '/v2/users/human', {
        username: input.username,
        organization: { orgId: opts.orgId },
        profile: { givenName: input.givenName, familyName: input.familyName, displayName: input.displayName },
        // returnCode: Zitadel must not send its own verification email — the
        // invitation (sendInvite) verifies the address and sets the password
        // in one step. The returned code is discarded unread.
        email: { email, returnCode: {} },
        ...(input.phone ? { phone: { phone: input.phone, returnCode: {} } } : {}),
      });
      if (!json?.userId) throw new IdpUnavailable('identity provider created no user');
      return { subject: json.userId, state: 'initial', email, emailVerified: false, hasPassword: false };
    },
    async sendInvite(subject) {
      // No urlTemplate: Zitadel's own hosted login page, on our subdomain
      // (D1), is where the invitation is completed.
      await call('POST', `/v2/users/${encodeURIComponent(subject)}/invite_code`, {
        sendCode: { applicationName: opts.applicationName },
      });
    },
    async issueSetupLink(subject) {
      const { json } = await call<{ user?: ZUser }>('GET', `/v2/users/${encodeURIComponent(subject)}`);
      const u = json?.user;
      if (!u?.userId || !u.human) throw new IdpUnavailable('identity provider has no such person', 404);
      if (!isPlaceholderEmail(u.human.email?.email?.toLowerCase() ?? null)) {
        throw new IdpRefused('a person with an email sets up from the invitation sent to their mailbox');
      }
      // returnCode: the code comes back to us instead of being emailed — to
      // a `.invalid` address it could never be delivered anyway.
      const created = await call<{ inviteCode?: string }>(
        'POST',
        `/v2/users/${encodeURIComponent(subject)}/invite_code`,
        { returnCode: {} },
      );
      const code = created.json?.inviteCode;
      if (typeof code !== 'string' || code.length === 0) throw new IdpUnavailable('identity provider returned no set-up code');
      // Zitadel's hosted invitation page (login v1: /ui/login/user/invite),
      // on the issuer's host — the same page an emailed invitation opens.
      const url = new URL(`${issuer.replace(/\/$/, '')}/ui/login/user/invite`);
      url.searchParams.set('userID', u.userId);
      url.searchParams.set('loginname', u.username ?? '');
      url.searchParams.set('code', code);
      url.searchParams.set('orgID', opts.orgId);
      return url.toString();
    },
    async deactivate(subject) {
      const u = await getUser(subject);
      if (!u || u.state === 'inactive') return;
      await call('POST', `/v2/users/${encodeURIComponent(subject)}/deactivate`, {});
    },
    async reactivate(subject) {
      const u = await getUser(subject);
      if (!u || u.state !== 'inactive') return;
      await call('POST', `/v2/users/${encodeURIComponent(subject)}/reactivate`, {});
    },
  };
}
