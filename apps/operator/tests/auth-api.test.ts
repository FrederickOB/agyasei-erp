/**
 * The console's sign-in and its /operator/trpc client, against a fake fetch.
 * WebCrypto is Node's real one, so the keys, proofs and PKCE are the same
 * calls a browser makes.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { b64urlDecode, jwkThumbprint, sha256B64url } from '@erp/browser-auth/webcrypto';
import { ApiError, operatorApi } from '../src/api';
import { authorize, beginSignIn, completeSignIn, currentSession, memoryKeyStore, SignedOut, signOut, type AuthDeps } from '../src/auth';

const API = 'https://api.test';
const ORIGIN = 'https://ops.test';
const IDP = 'https://idp.test/oauth/v2/authorize';

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    raw: m,
  };
}

const json = (part: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(b64urlDecode(part))) as Record<string, unknown>;

interface Seen {
  url: string;
  init: RequestInit | undefined;
}

let seen: Seen[];
let responder: (url: string, init: RequestInit | undefined) => Response;
let deps: AuthDeps & { storage: ReturnType<typeof memoryStorage> };
const now = 1_800_000_000_000;

beforeEach(() => {
  seen = [];
  responder = () => new Response('{}', { status: 404 });
  deps = {
    apiUrl: API,
    keys: memoryKeyStore(),
    storage: memoryStorage(),
    nowMs: () => now,
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, init });
      return responder(url, init);
    }) as typeof fetch,
  };
});

const configBody = (redirectUris = [`${ORIGIN}/callback`]) =>
  new Response(JSON.stringify({ oidc: { issuer: 'https://idp.test', authorizationEndpoint: IDP, clientId: 'console', scope: 'openid profile', redirectUris } }), {
    status: 200,
  });

async function signedIn(): Promise<void> {
  responder = (url) => {
    if (url === `${API}/operator/config`) return configBody();
    return new Response(
      JSON.stringify({ accessToken: 'OP-TOKEN', expiresAt: new Date(now + 30 * 60_000).toISOString(), operator: { issuer: 'https://idp.test', subject: 'ama' } }),
      { status: 200 },
    );
  };
  const url = new URL(await beginSignIn(deps, ORIGIN));
  await completeSignIn(deps, `${ORIGIN}/callback?code=C1&state=${url.searchParams.get('state')}`);
  seen = [];
}

describe('sign-in', () => {
  it('sends the browser to the IdP with PKCE and a nonce bound to a fresh non-extractable key', async () => {
    responder = () => configBody();
    const url = new URL(await beginSignIn(deps, ORIGIN));
    const key = await deps.keys.get();
    expect(key).toBeDefined();
    await expect(crypto.subtle.exportKey('jwk', key!.privateKey)).rejects.toThrow();
    expect(url.origin + url.pathname).toBe(IDP);
    expect(url.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/callback`);
    expect(url.searchParams.get('prompt')).toBe('login');
    expect(url.searchParams.get('nonce')!.startsWith(`${await jwkThumbprint(key!.publicJwk)}.`)).toBe(true);
    // The verifier stays in this tab; only its hash leaves.
    const pending = JSON.parse(deps.storage.raw.get('erp-operator.pending')!) as { verifier: string };
    expect(url.searchParams.get('code_challenge')).toBe(await sha256B64url(pending.verifier));
    expect(url.toString()).not.toContain(pending.verifier);
  });

  it('refuses to start when the API expects the console at another address', async () => {
    responder = () => configBody(['https://elsewhere.test/callback']);
    await expect(beginSignIn(deps, ORIGIN)).rejects.toThrow(/not the one the API expects/);
    expect(await deps.keys.get()).toBeUndefined();
  });

  it('says plainly when the API has no operator plane', async () => {
    await expect(beginSignIn(deps, ORIGIN)).rejects.toThrow(/not switched on/);
    // …or when the browser is given no CORS grant, which is what an off plane looks like.
    responder = () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(beginSignIn(deps, ORIGIN)).rejects.toThrow(/operator plane is switched off/);
  });

  it('exchanges the code at OUR API with a DPoP proof, and keeps the session for this tab', async () => {
    await signedIn();
    // Re-run to inspect the exchange itself.
    responder = (url) =>
      url.endsWith('/config')
        ? configBody()
        : new Response(JSON.stringify({ accessToken: 'T2', expiresAt: new Date(now + 1_800_000).toISOString(), operator: { issuer: 'i', subject: 's' } }), {
            status: 200,
          });
    const url = new URL(await beginSignIn(deps, ORIGIN));
    seen = [];
    const session = await completeSignIn(deps, `${ORIGIN}/callback?code=C2&state=${url.searchParams.get('state')}`);
    expect(session.accessToken).toBe('T2');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${API}/operator/session`);
    const body = JSON.parse(String(seen[0]!.init!.body)) as Record<string, string>;
    expect(body).toMatchObject({ code: 'C2', redirectUri: `${ORIGIN}/callback`, nonce: url.searchParams.get('nonce') });
    const proof = (seen[0]!.init!.headers as Record<string, string>)['dpop']!;
    expect(json(proof.split('.')[1]!)).toMatchObject({ htm: 'POST', htu: `${API}/operator/session` });
    expect(currentSession(deps)?.accessToken).toBe('T2');
    // The pending record is one-use.
    await expect(completeSignIn(deps, `${ORIGIN}/callback?code=C2&state=${url.searchParams.get('state')}`)).rejects.toThrow(/not started in this tab/);
  });

  it('refuses a callback this tab did not start, without calling the API', async () => {
    responder = () => configBody();
    await beginSignIn(deps, ORIGIN);
    seen = [];
    await expect(completeSignIn(deps, `${ORIGIN}/callback?code=C&state=FORGED`)).rejects.toThrow(/not started on this device/);
    expect(seen).toHaveLength(0);
  });

  it('explains a 403 as not-an-operator or no second factor', async () => {
    responder = (url) => (url.endsWith('/config') ? configBody() : new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }));
    const url = new URL(await beginSignIn(deps, ORIGIN));
    await expect(completeSignIn(deps, `${ORIGIN}/callback?code=C&state=${url.searchParams.get('state')}`)).rejects.toThrow(/not an operator|second factor/);
    expect(currentSession(deps)).toBeNull();
  });

  it('treats a session within 30 s of expiry as gone, and sign-out drops the key', async () => {
    deps.storage.setItem('erp-operator.session', JSON.stringify({ accessToken: 'x', expiresAt: new Date(now + 10_000).toISOString(), operator: { issuer: 'i', subject: 's' } }));
    expect(currentSession(deps)).toBeNull();
    await signedIn();
    expect(currentSession(deps)).not.toBeNull();
    await signOut(deps);
    expect(currentSession(deps)).toBeNull();
    expect(await deps.keys.get()).toBeUndefined();
    await expect(authorize(deps, 'GET', `${API}/x`)).rejects.toBeInstanceOf(SignedOut);
  });
});

describe('the /operator/trpc client', () => {
  it('sends a query as GET in the superjson envelope, with DPoP auth bound to the token', async () => {
    await signedIn();
    responder = () => new Response(JSON.stringify({ result: { data: { json: [{ tenantId: 't1' }] } } }), { status: 200 });
    const rows = await operatorApi(deps).listTenants({ status: 'active', q: 'kum' });
    expect(rows).toEqual([{ tenantId: 't1' }]);
    const u = new URL(seen[0]!.url);
    expect(u.pathname).toBe('/operator/trpc/tenants.list');
    expect(JSON.parse(u.searchParams.get('input')!)).toEqual({ json: { status: 'active', q: 'kum' } });
    const h = seen[0]!.init!.headers as Record<string, string>;
    expect(h['authorization']).toBe('DPoP OP-TOKEN');
    const payload = json(h['dpop']!.split('.')[1]!);
    expect(payload).toMatchObject({ htm: 'GET', htu: `${API}/operator/trpc/tenants.list`, ath: await sha256B64url('OP-TOKEN') });
  });

  it('sends a mutation as POST with a JSON body', async () => {
    await signedIn();
    responder = () => new Response(JSON.stringify({ result: { data: { json: { tenantId: 't', status: 'suspended' } } } }), { status: 200 });
    await operatorApi(deps).suspend('t', 'unpaid');
    expect(seen[0]!.init!.method).toBe('POST');
    expect(JSON.parse(String(seen[0]!.init!.body))).toEqual({ json: { tenantId: 't', reason: 'unpaid' } });
  });

  it('turns a refusal into an ApiError with the server’s message, and 401/403 into SignedOut', async () => {
    await signedIn();
    responder = () =>
      new Response(JSON.stringify({ error: { json: { message: 'tax rates unconfirmed: VAT', data: { code: 'PRECONDITION_FAILED' } } } }), { status: 412 });
    const err = await operatorApi(deps).activate('t').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ message: 'tax rates unconfirmed: VAT', code: 'PRECONDITION_FAILED', status: 412 });

    responder = () => new Response(JSON.stringify({ error: { json: { message: 'forbidden' } } }), { status: 403 });
    await expect(operatorApi(deps).whoami()).rejects.toBeInstanceOf(SignedOut);
  });

  it('refuses an answer it cannot read rather than guessing', async () => {
    await signedIn();
    responder = () => new Response(JSON.stringify({ result: { data: { json: 1, meta: { values: {} } } } }), { status: 200 });
    await expect(operatorApi(deps).whoami()).rejects.toThrow(/unexpected shape/);
  });

  it('makes no request at all without a session', async () => {
    await expect(operatorApi(deps).listTenants()).rejects.toBeInstanceOf(SignedOut);
    expect(seen).toHaveLength(0);
  });
});
