/**
 * OPERATOR SIGN-IN AND AUTHENTICATION (docs/proposals/onboarding-iam-operator.md
 * §3.3; 02-security §2.8 as amended by PR C).
 *
 * The operator console is a separate web app on a separate OIDC client. Its
 * sign-in runs the same hosted flow as the PWA (D1 = B): authorization code +
 * PKCE in the browser, the code exchanged HERE, never in the page. Then four
 * checks, each failing closed:
 *
 *   1. `(subject namespace, sub)` is in OPERATOR_SUBJECTS — an ENVIRONMENT
 *      list, not a table: write access to the database cannot mint an
 *      operator, and a tenant role cannot be escalated into one because no
 *      tenant role is consulted at all.
 *   2. the id_token's `amr` carries `mfa` (secondFactorProved): `otp` alone is
 *      not enough. An operator reads every tenant's registry.
 *   3. the id_token's `iss` is exactly OIDC_ISSUER (the verifier pins it).
 *   4. the browser key signs a DPoP proof, and the nonce is bound to it.
 *
 * The token minted is `aud: erp-operator`, 30 minutes, NO `tid`, bound to the
 * browser key. Every request re-checks OPERATOR_SUBJECTS, so removing a
 * person from the list ends their access at the next request, not at expiry.
 */
import { uuidv7 } from '@erp/db';
import { IdentityError } from '../identity/service.js';
import { DpopRejected, createReplayCache, verifyDpopProof, type ReplayCache, type VerifiedProof } from '../identity/dpop.js';
import type { KeyRing } from '../identity/keys.js';
import {
  CodeExchangeFailed,
  exchangeCode,
  secondFactorProved,
  type IdTokenVerifier,
  type OidcConfig,
} from '../identity/oidc.js';
import { TokenRejected, mintOperatorToken, verifyOperatorToken } from '../identity/tokens.js';

export interface OperatorIdentity {
  /** The subject namespace — OIDC_SUBJECT_ISSUER ?? OIDC_ISSUER. */
  readonly issuer: string;
  readonly subject: string;
  readonly jkt: string;
}

export interface OperatorSessionRequest {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly nonce: string;
}

export interface OperatorSessionResponse {
  readonly accessToken: string;
  readonly expiresAt: string;
  readonly operator: { readonly issuer: string; readonly subject: string };
}

export interface OperatorProof {
  readonly method: string;
  readonly url: string;
  readonly dpop: string | undefined;
}

export interface OperatorEvent {
  readonly kind: 'sign_in' | 'sign_in_refused';
  /** Refusal reason code only. Never a token, a code or an IdP body. */
  readonly reason?: string;
  /** `issuer|sub` of a recognised operator; absent for everyone else. */
  readonly operator?: string;
}

export interface OperatorAuthOptions {
  /** This API's token issuer (ERP_TOKEN_ISSUER). */
  readonly issuer: string;
  /** The API's signing ring — the same keys, a different audience. */
  readonly signing: KeyRing;
  /** `issuer|sub` pairs. Empty means nobody. */
  readonly subjects: ReadonlySet<string>;
  /** The OPERATOR client at the IdP (its own client id and redirect URIs). */
  readonly oidc: { readonly config: OidcConfig; readonly verifier: IdTokenVerifier };
  /** Exact redirect URIs the console may use. Anything else is refused before the IdP is called. */
  readonly redirectUris: readonly string[];
  readonly replay?: ReplayCache;
  readonly fetchFn?: typeof fetch;
  readonly nowMs?: () => number;
  readonly onEvent?: (e: OperatorEvent) => void;
}

export interface OperatorAuth {
  config(): Promise<{ issuer: string; authorizationEndpoint: string; clientId: string; scope: string; redirectUris: readonly string[] }>;
  proveKey(req: OperatorProof): Promise<VerifiedProof>;
  signIn(req: OperatorSessionRequest, proof: VerifiedProof): Promise<OperatorSessionResponse>;
  authenticate(token: string, req: OperatorProof): Promise<OperatorIdentity>;
  isOperator(issuer: string, subject: string): boolean;
}

/** Parse OPERATOR_SUBJECTS: `issuer|sub,issuer|sub`. Throws naming the variable, never a value. */
export function parseOperatorSubjects(raw: string | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const entry of raw.split(',').map((e) => e.trim()).filter(Boolean)) {
    const bar = entry.lastIndexOf('|');
    const issuer = entry.slice(0, bar);
    const sub = entry.slice(bar + 1);
    let ok = bar > 0 && sub.length > 0 && sub.length <= 300;
    try {
      new URL(issuer);
    } catch {
      ok = false;
    }
    if (!ok) throw new Error('OPERATOR_SUBJECTS must be a comma list of issuer|sub pairs');
    out.add(`${issuer}|${sub}`);
  }
  return out;
}

export function createOperatorAuth(opts: OperatorAuthOptions): OperatorAuth {
  const now = (): number => (opts.nowMs ?? Date.now)();
  const nowS = (): number => Math.floor(now() / 1000);
  const replay = opts.replay ?? createReplayCache();
  const event = (e: OperatorEvent): void => opts.onEvent?.(e);
  const isOperator = (issuer: string, subject: string): boolean => opts.subjects.has(`${issuer}|${subject}`);

  async function proveKey(req: OperatorProof, accessToken?: string): Promise<VerifiedProof> {
    if (!req.dpop) throw new IdentityError(401, 'dpop_required', 'a DPoP proof from the console’s browser key is required');
    try {
      return await verifyDpopProof(req.dpop, { method: req.method, url: req.url, accessToken, replay, nowS: nowS() });
    } catch (err) {
      if (err instanceof DpopRejected) throw new IdentityError(401, 'dpop_invalid', err.message);
      throw err;
    }
  }

  const refuse = (status: 400 | 401 | 403 | 503, code: string, message: string): never => {
    event({ kind: 'sign_in_refused', reason: code });
    throw new IdentityError(status, code, message);
  };

  return {
    isOperator,
    proveKey: (req) => proveKey(req),

    async config() {
      const d = await opts.oidc.verifier.discovery();
      return {
        issuer: opts.oidc.config.issuer,
        authorizationEndpoint: d.authorizationEndpoint,
        clientId: opts.oidc.config.clientId,
        scope: opts.oidc.config.scope ?? 'openid profile',
        redirectUris: opts.redirectUris,
      };
    },

    async signIn(req, proof) {
      if (!req.nonce.startsWith(`${proof.jkt}.`)) {
        return refuse(400, 'nonce_not_bound', 'the sign-in nonce is not bound to this browser key');
      }
      if (!opts.redirectUris.includes(req.redirectUri)) {
        return refuse(400, 'redirect_uri_not_allowed', 'that redirect URI is not the operator console’s');
      }
      let tokenEndpoint: string;
      try {
        tokenEndpoint = (await opts.oidc.verifier.discovery()).tokenEndpoint;
      } catch {
        return refuse(503, 'oidc_unavailable', 'the sign-in provider could not be reached — try again');
      }
      let idToken: string;
      try {
        idToken = await exchangeCode(
          tokenEndpoint,
          { code: req.code, codeVerifier: req.codeVerifier, redirectUri: req.redirectUri, clientId: opts.oidc.config.clientId },
          opts.fetchFn,
        );
      } catch (err) {
        if (err instanceof CodeExchangeFailed && !err.unavailable) return refuse(401, 'code_exchange_failed', err.message);
        return refuse(503, 'oidc_unavailable', 'the sign-in provider could not be reached — try again');
      }
      let subject: { issuer: string; subject: string; amr: readonly string[] };
      try {
        subject = await opts.oidc.verifier.verify(idToken, req.nonce, nowS());
      } catch (err) {
        return refuse(401, 'id_token_invalid', err instanceof Error ? err.message : String(err));
      }
      if (!replay.claim(`operator-nonce:${req.nonce}`, now() + 15 * 60 * 1000)) {
        return refuse(401, 'id_token_replayed', 'this sign-in has already been used');
      }
      // Membership BEFORE the second-factor check: a non-operator learns
      // nothing about what the IdP proved for them.
      if (!isOperator(subject.issuer, subject.subject)) {
        return refuse(403, 'not_an_operator', 'this sign-in is not an operator of this platform');
      }
      if (!secondFactorProved(subject.amr)) {
        event({ kind: 'sign_in_refused', reason: 'second_factor_required', operator: `${subject.issuer}|${subject.subject}` });
        throw new IdentityError(
          403,
          'second_factor_required',
          'operators sign in with a password AND an authenticator app — add one to your account and sign in again',
        );
      }
      const minted = await mintOperatorToken(
        opts.signing,
        opts.issuer,
        { sub: subject.subject, opi: subject.issuer, jti: uuidv7(), cnf: { jkt: proof.jkt } },
        { nowS: nowS() },
      );
      event({ kind: 'sign_in', operator: `${subject.issuer}|${subject.subject}` });
      return {
        accessToken: minted.token,
        expiresAt: new Date(minted.expiresAtS * 1000).toISOString(),
        operator: { issuer: subject.issuer, subject: subject.subject },
      };
    },

    async authenticate(token, req) {
      let claims;
      try {
        claims = await verifyOperatorToken(opts.signing, opts.issuer, token, { nowS: nowS() });
      } catch (err) {
        if (err instanceof TokenRejected) throw new IdentityError(401, 'token_invalid', err.message);
        throw err;
      }
      const proof = await proveKey(req, token);
      if (proof.jkt !== claims.cnf.jkt) {
        throw new IdentityError(401, 'dpop_key_mismatch', 'the DPoP proof was not signed by the key this token is bound to');
      }
      // Re-read on EVERY request: removal from the list is immediate.
      if (!isOperator(claims.opi, claims.sub)) {
        throw new IdentityError(403, 'not_an_operator', 'this sign-in is no longer an operator of this platform');
      }
      return { issuer: claims.opi, subject: claims.sub, jkt: proof.jkt };
    },
  };
}
