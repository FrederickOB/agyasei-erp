/**
 * The operator's sign-in, in the browser.
 *
 * 1. A fresh P-256 key is made per sign-in, NON-EXTRACTABLE, and kept in
 *    IndexedDB so it survives the trip to the IdP and back.
 * 2. The browser navigates to the IdP with PKCE and a nonce bound to that key
 *    (`${jkt}.${random}`). The IdP's origin never enters connect-src.
 * 3. On /callback the code and verifier go to OUR API (`POST /operator/session`)
 *    with a DPoP proof from the key; the API exchanges the code, checks the
 *    nonce against the proof's key, requires a second factor, re-checks the
 *    allow-list, and returns a 30-minute operator token bound to the key.
 * 4. Every /operator/trpc call carries `Authorization: DPoP <token>` and a
 *    fresh proof. A token copied out of this tab is useless without the key.
 *
 * There is no refresh: at 30 minutes the operator signs in again.
 */
import { operatorConfigResponse, operatorSessionResponse, type OperatorConfigResponse } from '@erp/contracts';
import { createDpopProof, type DeviceKey } from '@erp/browser-auth/dpop';
import { prepareAuthorization, readAuthorizationCallback, type PendingAuthorization } from '@erp/browser-auth/pkce';
import { exportPublicJwk, generateDeviceKeyPair, jwkThumbprint } from '@erp/browser-auth/webcrypto';

export interface OperatorSession {
  readonly accessToken: string;
  readonly expiresAt: string;
  readonly operator: { readonly issuer: string; readonly subject: string };
}

/** Where the key lives. IndexedDB in the browser; a Map in tests. */
export interface KeyStore {
  get(): Promise<DeviceKey | undefined>;
  set(key: DeviceKey): Promise<void>;
  clear(): Promise<void>;
}

export interface AuthDeps {
  readonly apiUrl: string;
  readonly keys: KeyStore;
  /** sessionStorage in the browser: one tab's sign-in, gone when the tab closes. */
  readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly fetchFn?: typeof fetch;
  readonly nowMs?: () => number;
}

const PENDING = 'erp-operator.pending';
const SESSION = 'erp-operator.session';
/** Stop using a token this long before the API would refuse it. */
const EXPIRY_SKEW_MS = 30_000;

export class SignedOut extends Error {
  constructor(message = 'signed out') {
    super(message);
    this.name = 'SignedOut';
  }
}

export function callbackUrl(origin: string): string {
  return `${origin}/callback`;
}

async function fetchConfig(deps: AuthDeps): Promise<OperatorConfigResponse['oidc']> {
  let res: Response;
  try {
    res = await (deps.fetchFn ?? fetch)(`${deps.apiUrl}/operator/config`);
  } catch {
    // With the plane off the API sends this origin no CORS grant at all, so
    // the browser reports a network failure rather than a 404.
    throw new Error('the API could not be reached, or its operator plane is switched off');
  }
  if (!res.ok) throw new Error(res.status === 404 ? 'the operator plane is not switched on at this API' : `sign-in is unavailable (${res.status})`);
  const parsed = operatorConfigResponse.safeParse(await res.json());
  if (!parsed.success) throw new Error('the API answered sign-in configuration in an unexpected shape');
  return parsed.data.oidc;
}

/** Step 1–2: make the key, remember the attempt, return where to send the browser. */
export async function beginSignIn(deps: AuthDeps, origin: string): Promise<string> {
  const config = await fetchConfig(deps);
  const redirectUri = callbackUrl(origin);
  if (!config.redirectUris.includes(redirectUri)) {
    throw new Error(`this console's address (${origin}) is not the one the API expects`);
  }
  const pair = await generateDeviceKeyPair();
  const publicJwk = await exportPublicJwk(pair.publicKey);
  await deps.keys.set({ privateKey: pair.privateKey, publicJwk });
  const { url, pending } = await prepareAuthorization(config, await jwkThumbprint(publicJwk), redirectUri, {
    prompt: 'login',
    nowMs: (deps.nowMs ?? Date.now)(),
  });
  deps.storage.setItem(PENDING, JSON.stringify(pending));
  deps.storage.removeItem(SESSION);
  return url;
}

/** Step 3: the callback. Throws (with a reason a person can read) on anything off. */
export async function completeSignIn(deps: AuthDeps, href: string): Promise<OperatorSession> {
  const raw = deps.storage.getItem(PENDING);
  deps.storage.removeItem(PENDING); // one use, whatever happens
  if (!raw) throw new Error('this sign-in was not started in this tab — start again');
  const pending = JSON.parse(raw) as PendingAuthorization;
  const code = readAuthorizationCallback(href, pending, (deps.nowMs ?? Date.now)());
  const key = await deps.keys.get();
  if (!key) throw new Error('the sign-in key is missing — start again');
  const url = `${deps.apiUrl}/operator/session`;
  const res = await (deps.fetchFn ?? fetch)(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', dpop: await createDpopProof(key, 'POST', url) },
    body: JSON.stringify({ code, codeVerifier: pending.verifier, redirectUri: pending.redirectUri, nonce: pending.nonce }),
  });
  if (!res.ok) {
    let reason = '';
    try {
      const body = (await res.json()) as { error?: unknown; message?: unknown };
      reason = typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : '';
    } catch {
      reason = '';
    }
    if (res.status === 403) throw new Error('this account is not an operator, or signed in without its second factor');
    throw new Error(`sign-in was refused (${res.status}${reason ? `: ${reason}` : ''})`);
  }
  const parsed = operatorSessionResponse.safeParse(await res.json());
  if (!parsed.success) throw new Error('the API answered sign-in in an unexpected shape');
  deps.storage.setItem(SESSION, JSON.stringify(parsed.data));
  return parsed.data;
}

export function currentSession(deps: Pick<AuthDeps, 'storage' | 'nowMs'>): OperatorSession | null {
  const raw = deps.storage.getItem(SESSION);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as OperatorSession;
    if (Date.parse(s.expiresAt) - EXPIRY_SKEW_MS <= (deps.nowMs ?? Date.now)()) return null;
    return s;
  } catch {
    return null;
  }
}

export async function signOut(deps: Pick<AuthDeps, 'storage' | 'keys'>): Promise<void> {
  deps.storage.removeItem(SESSION);
  deps.storage.removeItem(PENDING);
  await deps.keys.clear();
}

/** Step 4: the headers one /operator/trpc request needs. */
export async function authorize(deps: AuthDeps, method: string, url: string): Promise<Record<string, string>> {
  const session = currentSession(deps);
  const key = await deps.keys.get();
  if (!session || !key) throw new SignedOut();
  return {
    authorization: `DPoP ${session.accessToken}`,
    dpop: await createDpopProof(key, method, url, session.accessToken, (deps.nowMs ?? Date.now)()),
  };
}

// --- browser key store ------------------------------------------------------

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

/** The CryptoKey is stored by structured clone; its private bytes never exist in JS. */
export function indexedDbKeyStore(name = 'erp-operator-console'): KeyStore {
  let dbp: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    dbp ??= new Promise((resolve, reject) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('IndexedDB open failed'));
    });
    return dbp;
  };
  const store = async (mode: IDBTransactionMode) => (await open()).transaction('kv', mode).objectStore('kv');
  return {
    get: async () => (await req((await store('readonly')).get('key'))) as DeviceKey | undefined,
    set: async (key) => {
      await req((await store('readwrite')).put(key, 'key'));
    },
    clear: async () => {
      await req((await store('readwrite')).delete('key'));
    },
  };
}

export function memoryKeyStore(): KeyStore {
  let key: DeviceKey | undefined;
  return {
    get: async () => key,
    set: async (k) => {
      key = k;
    },
    clear: async () => {
      key = undefined;
    },
  };
}
