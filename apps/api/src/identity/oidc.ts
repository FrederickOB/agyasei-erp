/**
 * The platform as an OIDC RELYING PARTY, and nothing more (02 §2.2, ADR-0003
 * amendment A4). Provider-generic: Zitadel, Auth0 EU, Keycloak — chosen at
 * provisioning, configured here by issuer + client id.
 *
 * The flow, end to end:
 *   1. The PWA sends the browser to the IdP's hosted sign-in page
 *      (authorization code + PKCE, as a PUBLIC client) with
 *      nonce = `${device jkt}.${random}`.
 *   2. The IdP redirects back with a code. The PWA sends the code, its PKCE
 *      verifier, the nonce and a DPoP proof from its enrolled key to
 *      `POST /auth/session`. The API, not the browser, exchanges the code at
 *      the IdP's token endpoint (`exchangeCode` below), so the page never
 *      opens a connection to the IdP and its CSP `connect-src` need not
 *      list it. (The older shape — the PWA exchanges the code itself and
 *      posts the id_token — is still accepted, for bundles cached on tablets.)
 *   3. This module verifies the id_token: signature via the IdP's JWKS (alg
 *      pinned, never HS* or none), exact `iss`, `aud` contains our client id,
 *      `azp` is ours when there are several audiences, exp/iat, and the nonce.
 *   4. The CALLER binds the nonce to the PROVEN device key (the jkt prefix
 *      must equal the DPoP thumbprint), so an id_token lifted from one tablet
 *      cannot sign anyone in on another.
 *
 * The one other claim read is `amr` (RFC 8176), and only to ask "did the IdP
 * verify two factors for this sign-in?" (02 §2.2: a second factor is
 * required for anyone holding an is_sensitive permission). It can only ever
 * REFUSE a sign-in, never grant anything.
 *
 * WHAT IS NEVER READ FROM THE ID TOKEN: a tenant, an org, a role, a group,
 * an email used as identity. A tenant administrator can edit IdP-side claims;
 * only `iss` + `sub` are used, and they are mapped to OUR user record — whose
 * tenant_id is the only tenant this login can ever have (CLAUDE.md §2.1).
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export interface OidcConfig {
  /** Exact issuer string the IdP puts in `iss`. */
  readonly issuer: string;
  /** Our client id at the IdP — the id_token's audience. */
  readonly clientId: string;
  /** Accepted id_token algorithms. Asymmetric only; HS* and none are refused at config. */
  readonly algorithms: readonly string[];
  /** Override for the JWKS URI (otherwise from discovery). */
  readonly jwksUri?: string | undefined;
  /** Scope requested by the PWA. */
  readonly scope?: string | undefined;
  /**
   * The namespace a subject is RECORDED under (user_account.subject_issuer).
   * Defaults to `issuer`. Set it when the same IdP instance moves to a new
   * hostname — a custom sign-in domain such as auth.<product> — so the `iss`
   * in new tokens changes but every existing user keeps signing in. Only the
   * configured `issuer` is ever accepted in a token; this value is never
   * compared with anything a client sends.
   */
  readonly subjectIssuer?: string | undefined;
  /** Where a person manages their own sign-in (adds an authenticator app). Shown, never fetched. */
  readonly accountUrl?: string | undefined;
}

export interface OidcDiscovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly endSessionEndpoint?: string | undefined;
}

export class IdTokenRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdTokenRejected';
  }
}

/** §2.2: the IdP must offer EdDSA or ES256; RS256 is accepted only if configured. */
export const DEFAULT_ID_TOKEN_ALGS = ['ES256', 'EdDSA'] as const;

export function assertAsymmetricAlgs(algs: readonly string[]): void {
  if (algs.length === 0) throw new Error('OIDC: at least one id_token algorithm is required');
  for (const a of algs) {
    if (a === 'none' || /^HS/i.test(a)) {
      throw new Error(`OIDC: id_token algorithm ${a} is refused — symmetric or unsigned`);
    }
  }
}

/** A freshly-issued id_token only: sign-in is interactive, so an old one is a replay. */
export const ID_TOKEN_MAX_AGE_S = 10 * 60;

export interface VerifiedSubject {
  /** The subject namespace (config.subjectIssuer ?? config.issuer) — what user_account stores. */
  readonly issuer: string;
  readonly subject: string;
  readonly nonce: string;
  /** The id_token's `amr`, strings only; empty when the IdP sent none. */
  readonly amr: readonly string[];
}

/**
 * Did the IdP verify two factors for this sign-in? RFC 8176 `mfa`. Zitadel
 * adds it whenever two or more factors were checked (password + TOTP, or a
 * passkey); Keycloak and Auth0 emit `amr` only when configured to. An IdP
 * that sends no `amr` proves nothing — the answer is no.
 */
export function secondFactorProved(amr: readonly string[]): boolean {
  return amr.includes('mfa');
}

export interface IdTokenVerifier {
  verify(idToken: string, expectedNonce: string, nowS?: number): Promise<VerifiedSubject>;
  discovery(): Promise<OidcDiscovery>;
}

export async function discover(issuer: string, fetchFn: typeof fetch = fetch): Promise<OidcDiscovery> {
  const base = issuer.endsWith('/') ? issuer.slice(0, -1) : issuer;
  const res = await fetchFn(`${base}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  const doc = (await res.json()) as Record<string, unknown>;
  if (doc['issuer'] !== issuer) {
    // A discovery document for a DIFFERENT issuer is a mis-configuration or
    // an attack; either way the id_tokens it describes are not ours to trust.
    throw new Error(`OIDC discovery: issuer mismatch (${String(doc['issuer'])} ≠ ${issuer})`);
  }
  const str = (k: string): string => {
    const v = doc[k];
    if (typeof v !== 'string' || v.length === 0) throw new Error(`OIDC discovery: ${k} missing`);
    return v;
  };
  const end = doc['end_session_endpoint'];
  return {
    issuer,
    authorizationEndpoint: str('authorization_endpoint'),
    tokenEndpoint: str('token_endpoint'),
    jwksUri: str('jwks_uri'),
    endSessionEndpoint: typeof end === 'string' ? end : undefined,
  };
}

export function createIdTokenVerifier(
  config: OidcConfig,
  opts: {
    /** Inject the key source (tests, the dev IdP). Default: remote JWKS from discovery. */
    keys?: JWTVerifyGetKey;
    /** Inject discovery (tests). Default: fetch it once, lazily. */
    discovery?: OidcDiscovery;
    fetchFn?: typeof fetch;
  } = {},
): IdTokenVerifier {
  assertAsymmetricAlgs(config.algorithms);
  let disco: Promise<OidcDiscovery> | null = opts.discovery ? Promise.resolve(opts.discovery) : null;
  let keys: JWTVerifyGetKey | null = opts.keys ?? null;

  const getDiscovery = (): Promise<OidcDiscovery> => {
    if (!disco) {
      disco = discover(config.issuer, opts.fetchFn).catch((err: unknown) => {
        disco = null; // retry next time; never cache a failure
        throw err;
      });
    }
    return disco;
  };

  const getKeys = async (): Promise<JWTVerifyGetKey> => {
    if (keys) return keys;
    const uri = config.jwksUri ?? (await getDiscovery()).jwksUri;
    // createRemoteJWKSet refetches on an unknown kid, rate-limited by its
    // cooldown — §2.2's "one refetch, then fail".
    keys = createRemoteJWKSet(new URL(uri), { cooldownDuration: 60_000 });
    return keys;
  };

  return {
    discovery: getDiscovery,
    async verify(idToken, expectedNonce, nowS) {
      const now = nowS ?? Math.floor(Date.now() / 1000);
      let payload: Record<string, unknown>;
      try {
        const verified = await jwtVerify(idToken, await getKeys(), {
          algorithms: [...config.algorithms],
          issuer: config.issuer,
          audience: config.clientId,
          clockTolerance: 60,
          currentDate: new Date(now * 1000),
        });
        payload = verified.payload as Record<string, unknown>;
      } catch (err) {
        throw new IdTokenRejected(`id_token refused: ${err instanceof Error ? err.message : String(err)}`);
      }
      const aud = payload['aud'];
      if (Array.isArray(aud) && aud.length > 1 && payload['azp'] !== config.clientId) {
        throw new IdTokenRejected('id_token refused: several audiences and azp is not this client');
      }
      const iat = payload['iat'];
      if (typeof iat !== 'number' || iat > now + 60 || now - iat > ID_TOKEN_MAX_AGE_S) {
        throw new IdTokenRejected('id_token refused: not freshly issued');
      }
      const sub = payload['sub'];
      if (typeof sub !== 'string' || sub.length === 0 || sub.length > 255) {
        throw new IdTokenRejected('id_token refused: no usable sub');
      }
      if (typeof payload['nonce'] !== 'string' || payload['nonce'] !== expectedNonce) {
        throw new IdTokenRejected('id_token refused: nonce does not match this sign-in');
      }
      const rawAmr = payload['amr'];
      const amr = Array.isArray(rawAmr) ? rawAmr.filter((v): v is string => typeof v === 'string').slice(0, 16) : [];
      return { issuer: config.subjectIssuer ?? config.issuer, subject: sub, nonce: expectedNonce, amr };
    },
  };
}

// ---------------------------------------------------------------------------
// The code exchange, done by the API on the PWA's behalf
// ---------------------------------------------------------------------------

export class CodeExchangeFailed extends Error {
  constructor(
    message: string,
    /** true when the IdP could not be reached or answered 5xx — retryable, not the user's fault. */
    readonly unavailable: boolean,
  ) {
    super(message);
    this.name = 'CodeExchangeFailed';
  }
}

export const CODE_EXCHANGE_TIMEOUT_MS = 10_000;

/**
 * Exchange an authorization code at the IdP's token endpoint as the PUBLIC
 * client (PKCE, no secret) and return the id_token. The IdP checks the code,
 * the verifier against the challenge it was given, and that the redirect URI
 * is the one the code was issued for, so this adds no power: anyone holding a
 * code and its verifier could exchange it themselves. The access and refresh
 * tokens the IdP also returns are DISCARDED — the platform mints its own.
 *
 * Error messages never carry the IdP's response body.
 */
export async function exchangeCode(
  tokenEndpoint: string,
  input: { readonly code: string; readonly codeVerifier: string; readonly redirectUri: string; readonly clientId: string },
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = CODE_EXCHANGE_TIMEOUT_MS,
): Promise<string> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.codeVerifier,
  });
  let res: Response;
  try {
    res = await fetchFn(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CodeExchangeFailed('the sign-in provider could not be reached', true);
  }
  if (res.status >= 500) throw new CodeExchangeFailed(`the sign-in provider failed (${res.status})`, true);
  if (!res.ok) throw new CodeExchangeFailed(`the sign-in provider would not issue a token (${res.status})`, false);
  let json: { id_token?: unknown };
  try {
    json = (await res.json()) as { id_token?: unknown };
  } catch {
    throw new CodeExchangeFailed('the sign-in provider answered in an unexpected shape', true);
  }
  if (typeof json.id_token !== 'string') throw new CodeExchangeFailed('the sign-in provider returned no id_token', false);
  return json.id_token;
}
