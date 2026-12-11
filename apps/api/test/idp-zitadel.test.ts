/**
 * The Zitadel UserService v2 client against a recorded-shape fetch double:
 * request paths and bodies, the org scoping, the mapping rules the link
 * policy depends on, and that no error ever carries a provider body.
 */
import { describe, expect, it } from 'vitest';
import { idpFromEnv } from '../src/identity/idp/config.js';
import { IdpConflict, IdpUnavailable } from '../src/identity/idp/types.js';
import { createZitadelIdp, userFromZitadel } from '../src/identity/idp/zitadel.js';

const ISSUER = 'https://acme-x1.zitadel.cloud';

interface Seen {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

function double(answer: (seen: Seen) => { status: number; body?: unknown }) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const s: Seen = {
      method: init.method ?? 'GET',
      url,
      auth: (init.headers as Record<string, string>)['authorization'] ?? null,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    seen.push(s);
    const a = answer(s);
    return new Response(a.body === undefined ? '' : JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { seen, fetchFn };
}

const client = (fetchFn: typeof fetch) =>
  createZitadelIdp({ issuer: ISSUER, orgId: 'org-1', credential: { kind: 'pat', token: 'pat-secret' }, applicationName: 'X', fetchFn });

describe('mapping', () => {
  it('a placeholder address is never "verified", whatever the provider says', () => {
    const u = userFromZitadel({
      userId: '1',
      state: 'USER_STATE_ACTIVE',
      human: { email: { email: 'no-email-1@users.invalid', isVerified: true } },
    });
    expect(u?.emailVerified).toBe(false);
  });

  it('the zero time means "no password"; a machine user is not a person; an unknown state is not usable', () => {
    expect(userFromZitadel({ userId: '1', human: { passwordChanged: '0001-01-01T00:00:00Z' } })?.hasPassword).toBe(false);
    expect(userFromZitadel({ userId: '1', human: { passwordChanged: '2026-12-01T10:00:00Z' } })?.hasPassword).toBe(true);
    expect(userFromZitadel({ userId: '1' })).toBeNull();
    expect(userFromZitadel({ userId: '1', state: 'USER_STATE_DELETED', human: {} })?.state).toBe('inactive');
  });
});

describe('requests', () => {
  it('searches humans by email, inside our organisation only, with the service token', async () => {
    const d = double(() => ({ status: 200, body: { result: [] } }));
    await client(d.fetchFn).findByEmail('Kofi@Example.com');
    expect(d.seen[0]).toMatchObject({ method: 'POST', url: `${ISSUER}/v2/users`, auth: 'Bearer pat-secret' });
    const queries = (d.seen[0]!.body as { queries: unknown[] }).queries;
    expect(queries).toContainEqual({ organizationIdQuery: { organizationId: 'org-1' } });
    expect(queries).toContainEqual({ typeQuery: { type: 'TYPE_HUMAN' } });
    expect(queries).toContainEqual({
      emailQuery: { emailAddress: 'kofi@example.com', method: 'TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE' },
    });
  });

  it('creates a person in our organisation without Zitadel sending its own verification mail', async () => {
    const d = double(() => ({ status: 201, body: { userId: '42' } }));
    const u = await client(d.fetchFn).createHuman({
      username: 'kofi.abc', givenName: 'Kofi', familyName: 'Mensah', displayName: 'Kofi Mensah', email: null,
    });
    expect(u.subject).toBe('42');
    const body = d.seen[0]!.body as { organization: unknown; email: { email: string; returnCode: unknown } };
    expect(d.seen[0]!.url).toBe(`${ISSUER}/v2/users/human`);
    expect(body.organization).toEqual({ orgId: 'org-1' });
    expect(body.email.returnCode).toEqual({});
    expect(body.email.email).toMatch(/@users\.invalid$/);
  });

  it('deactivate is idempotent: an inactive user is left alone', async () => {
    const d = double((s) =>
      s.method === 'GET' ? { status: 200, body: { user: { userId: '7', state: 'USER_STATE_INACTIVE', human: {} } } } : { status: 200, body: {} },
    );
    await client(d.fetchFn).deactivate('7');
    expect(d.seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('409 is a conflict; any other failure is "unavailable" with a status and NO provider body', async () => {
    const conflict = double(() => ({ status: 409, body: { message: 'User kofi@example.com already exists' } }));
    await expect(client(conflict.fetchFn).createHuman({
      username: 'k', givenName: 'K', familyName: 'M', displayName: 'K M', email: 'kofi@example.com',
    })).rejects.toBeInstanceOf(IdpConflict);

    const broken = double(() => ({ status: 500, body: { message: 'internal: kofi@example.com Kofi Mensah' } }));
    const err = (await client(broken.fetchFn).findByEmail('kofi@example.com').catch((e: unknown) => e)) as IdpUnavailable;
    expect(err).toBeInstanceOf(IdpUnavailable);
    expect(err.status).toBe(500);
    expect(err.message).not.toMatch(/kofi|Mensah|example/i);
  });

  it('an unreachable provider is "unavailable", and the token never appears in the error', async () => {
    const fetchFn = (async () => {
      throw new TypeError('fetch failed: Bearer pat-secret');
    }) as unknown as typeof fetch;
    const err = (await client(fetchFn).getUser('1').catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(IdpUnavailable);
    expect(err.message).not.toContain('pat-secret');
  });
});

describe('configuration fails closed', () => {
  const base = { OIDC_ISSUER: ISSUER, ZITADEL_ORG_ID: 'org-1', ZITADEL_SERVICE_PAT: 'p' };
  it('unset means no admin client at all', () => {
    expect(idpFromEnv({})).toBeUndefined();
  });
  it('the fake is refused in production', () => {
    expect(() => idpFromEnv({ IDP_PROVIDER: 'fake', NODE_ENV: 'production' })).toThrow(/refused/);
  });
  it('zitadel without its organisation or a credential refuses to start, naming the variable and never a value', () => {
    expect(() => idpFromEnv({ IDP_PROVIDER: 'zitadel', ...base, ZITADEL_ORG_ID: undefined })).toThrow(/ZITADEL_ORG_ID/);
    expect(() => idpFromEnv({ IDP_PROVIDER: 'zitadel', ...base, ZITADEL_SERVICE_PAT: undefined })).toThrow(/ZITADEL_SERVICE_PAT/);
    expect(() =>
      idpFromEnv({ IDP_PROVIDER: 'zitadel', ...base, ZITADEL_SERVICE_KEY_JSON: '{"keyId":"k","key":"x","userId":"u"}' }),
    ).toThrow(/not both/);
    expect(() => idpFromEnv({ IDP_PROVIDER: 'zitadel', ...base, ZITADEL_SERVICE_PAT: undefined, ZITADEL_SERVICE_KEY_JSON: 'nope-secret' }))
      .toThrow(/^(?!.*nope-secret).*not valid JSON/);
  });
  it('a complete configuration builds a client bound to the issuer', () => {
    expect(idpFromEnv({ IDP_PROVIDER: 'zitadel', ...base })?.issuer).toBe(ISSUER);
  });
  it('after a move to a custom domain, people are recorded under OIDC_SUBJECT_ISSUER, not the new hostname', () => {
    const moved = idpFromEnv({
      IDP_PROVIDER: 'zitadel',
      ...base,
      OIDC_ISSUER: 'https://auth.product.example',
      OIDC_SUBJECT_ISSUER: ISSUER,
    });
    expect(moved?.issuer).toBe(ISSUER);
  });
});
