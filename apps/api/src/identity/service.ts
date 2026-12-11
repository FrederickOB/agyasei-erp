/**
 * THE IDENTITY SERVICE — enrolment, sign-in, refresh, per-request
 * authentication, the offline lease, and the revoked-device drain.
 * (02-security §2.2, §2.5, §2.7; ADR-0003 A1/A4.)
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHERE THE TENANT COMES FROM, at every entry point — the whole point
 * ─────────────────────────────────────────────────────────────────────────
 *   enrol      the enrolment CODE (route: SHA-256 → tenant). Never a field.
 *              Or the owner's onboarding LINK (route: SHA-256 → tenant),
 *              which stands in for a code for the tenant's first device.
 *   sign-in    the device KEY, proven by a DPoP signature (route: jkt →
 *              tenant). The IdP's id_token contributes `iss` + `sub` only,
 *              mapped to a user INSIDE that tenant; no IdP claim names a tenant.
 *   refresh    the device KEY again, plus a rotating secret bound to it.
 *   requests   the access token we signed (`tid`), bound to the key by
 *              cnf.jkt and a fresh DPoP proof on every request.
 *
 * A client-supplied tenant id has no field to arrive in.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * FAILURE IS CLOSED AND NAMED
 * ─────────────────────────────────────────────────────────────────────────
 * Every refusal is an IdentityError with an HTTP status and a stable code:
 *   401  no valid credential (bad token, bad proof, unknown device, dead session)
 *   403  a valid credential that may not do this (suspended device, inactive user)
 *   423  device_revoked — §3.3.4's retryable set: keep trying, drain, then wipe
 *   429  enrolment rate limit
 *   503  the revocation store could not be read — refused, NOT admitted (§2.2 step 4)
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { calculateJwkThumbprint } from 'jose';
import {
  deterministicUuid,
  uuidv7,
  type HlcClock,
} from '@erp/db';
import type {
  AuthConfigResponse,
  DeviceRevokedBody,
  DrainResponse,
  EnrolRequest,
  EnrolResponse,
  InviteAcceptResponse,
  InviteInspectResponse,
  LeaseEnvelope,
  OfflineMode,
  OnboardEnrolRequest,
  RefreshRequest,
  SessionRequest,
  SessionResponse,
} from '@erp/contracts';
import type { PreTenantRunner, Queryable, TenantRunner } from '../db.js';
import { runIdempotent, type JsonValue } from '../pipeline.js';
import { openConflictReview } from '../routers/sequence.js';
import type { VerifiedIdentity } from '../auth.js';
import { recordIdentityEvent, serverWrite } from './audit.js';
import { DpopRejected, createReplayCache, verifyDpopProof, type ReplayCache, type VerifiedProof } from './dpop.js';
import {
  ENROLMENT_CODE_TTL_S,
  hashEnrolmentCode,
  normaliseEnrolmentCode,
} from './enrolment-code.js';
import { IdpUnavailable, type IdpAdminClient } from './idp/types.js';
import { isPlaceholderEmail } from './idp/link.js';
import { hashInviteToken, loadInvite, maskEmail } from './invite.js';
import type { KeyRing } from './keys.js';
import { DEFAULT_LEASE_POLICY, leaseClaimsFor, signLease, type LeasePolicy } from './lease.js';
import { CodeExchangeFailed, exchangeCode, secondFactorProved, type IdTokenVerifier, type OidcConfig } from './oidc.js';
import {
  ENROL_PER_SOURCE_PER_HOUR,
  ENROL_PER_TENANT_PER_HOUR,
  HOUR_MS,
  createRateLimiter,
  type RateLimiter,
} from './rate-limit.js';
import {
  TokenRejected,
  mintAccessToken,
  mintSyncToken,
  verifyAccessToken,
  type MintedToken,
} from './tokens.js';

export class IdentityError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 423 | 429 | 503,
    readonly code: string,
    message: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'IdentityError';
  }
  toBody(): Record<string, unknown> {
    return this.body ?? { error: this.code, message: this.message };
  }
}

/** Something a human must look at now (tenant enrolment limit, an abandoned drain). */
export interface IdentityAlert {
  readonly kind: 'enrolment_rate_limit' | 'drain_abandoned' | 'refresh_reuse';
  readonly tenantId: string;
  readonly deviceId?: string;
  readonly detail: string;
}

export interface IdentityServiceOptions {
  readonly runner: TenantRunner;
  readonly preTenant: PreTenantRunner;
  readonly clock: HlcClock;
  /** Our token issuer — exact `iss` on every token we mint. */
  readonly issuer: string;
  readonly signing: KeyRing;
  /** SEPARATE from `signing` (§2.7). */
  readonly leaseKeys: KeyRing;
  readonly leasePolicy?: LeasePolicy;
  readonly oidc?: { readonly config: OidcConfig; readonly verifier: IdTokenVerifier } | undefined;
  /** Session sliding lifetime and absolute cap (refresh credential horizon). */
  readonly sessionIdleS?: number;
  readonly sessionMaxS?: number;
  readonly replay?: ReplayCache;
  readonly perSource?: RateLimiter;
  readonly perTenant?: RateLimiter;
  readonly perSourceInvite?: RateLimiter;
  /** How long a revocation-store answer may be reused. Default 5 s. */
  readonly revocationCacheMs?: number;
  readonly onAlert?: (alert: IdentityAlert) => void;
  readonly nowMs?: () => number;
  /** Outbound HTTP for the code exchange at the IdP (tests inject a fake token endpoint). */
  readonly fetchFn?: typeof fetch;
  /**
   * The IdP's admin surface, for staff set-up links (POST /invite/accept).
   * Absent: a staff link answers 503 idp_not_configured.
   */
  readonly idp?: IdpAdminClient | undefined;
}

/**
 * 02 §2.2: a second factor is required at sign-in for anyone holding a
 * permission flagged is_sensitive — at ANY location, through ANY role,
 * including an owner role (which holds the whole catalogue). Asked inside the
 * tenant's transaction, so RLS scopes it; app.effective_permission already
 * excludes disabled users and grants outside their effective window.
 */
async function needsSecondFactor(tx: Queryable, userId: string): Promise<boolean> {
  const r = await tx.query<{ needs: boolean }>(
    `select exists (
       select 1 from app.effective_permission ep
         join platform.permission p on p.code = ep.permission_code
        where ep.user_id = $1 and p.is_sensitive
     ) as needs`,
    [userId],
  );
  return r.rows[0]?.needs === true;
}

const SECOND_FACTOR_MESSAGE =
  'your role needs a second sign-in step — add an authenticator app to your sign-in account, then sign in again';

/** Device sessions: 30 days sliding, 90 days absolute — then an online IdP sign-in. */
export const SESSION_IDLE_S = 30 * 24 * 60 * 60;
export const SESSION_MAX_S = 90 * 24 * 60 * 60;
/** §2.7 step 5: the client wipes 24 h after its first 423; the server allows an hour's slack. */
export const DRAIN_WINDOW_S = 25 * 60 * 60;

export interface RequestProof {
  readonly method: string;
  readonly url: string;
  readonly dpop: string | undefined;
}

interface DeviceRow {
  id: string;
  jkt: string;
  status: 'active' | 'suspended' | 'retired';
  retired_reason: string | null;
  drain_opened_at: string | null;
  label: string;
  form_factor: string;
}

const sha256 = (s: string | Buffer): Buffer => createHash('sha256').update(s).digest();

function safeEqual(a: Buffer, b: Buffer | null): boolean {
  return b !== null && a.length === b.length && timingSafeEqual(a, b);
}

function toBuffer(v: unknown): Buffer | null {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === 'string' && v.startsWith('\\x')) return Buffer.from(v.slice(2), 'hex');
  return null;
}

export interface IdentityService {
  readonly issuer: string;
  jwks(): { keys: unknown[] };
  leaseJwks(): { keys: unknown[] };
  authConfig(): Promise<AuthConfigResponse>;
  /** The configured IdP issuer — what a new user's subject is recorded under. */
  oidcIssuer(): string | null;
  /** Verify a DPoP proof for a request that carries no access token. */
  proveDevice(req: RequestProof): Promise<VerifiedProof>;
  enrol(req: EnrolRequest, proof: VerifiedProof, source: string): Promise<EnrolResponse>;
  /** POST /invite/inspect — public: what an invite link is for, before anyone commits. */
  inspectInvite(token: string, source: string): Promise<InviteInspectResponse>;
  /** POST /onboard/enrol — the owner's onboarding link enrols the tenant's FIRST device. */
  enrolByInvite(req: OnboardEnrolRequest, proof: VerifiedProof, source: string): Promise<EnrolResponse>;
  /** POST /invite/accept — a staff link for a person with no email → the IdP's one-time set-up page. */
  acceptStaffInvite(token: string, source: string): Promise<InviteAcceptResponse>;
  signIn(req: SessionRequest, proof: VerifiedProof): Promise<SessionResponse>;
  refresh(req: RefreshRequest, proof: VerifiedProof): Promise<SessionResponse>;
  signOut(identity: VerifiedIdentity): Promise<void>;
  /** §2.2 verification, all four steps, for one request. Throws IdentityError. */
  authenticate(accessToken: string, req: RequestProof): Promise<VerifiedIdentity>;
  syncToken(identity: VerifiedIdentity): Promise<MintedToken>;
  lease(identity: VerifiedIdentity): Promise<LeaseEnvelope>;
  /** Drop cached revocation answers for a device (after a local revoke). */
  forgetDevice(tenantId: string, deviceId: string): void;
  drain(proof: VerifiedProof, ops: readonly DrainOp[]): Promise<DrainResponse>;
  drainAbandoned(proof: VerifiedProof, undrainedCount: number): Promise<void>;
}

export interface DrainOp {
  readonly idempotency_key: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly claimed_hlc?: string | undefined;
  readonly client_wall_at?: string | undefined;
}

export function createIdentityService(opts: IdentityServiceOptions): IdentityService {
  const now = (): number => (opts.nowMs ?? Date.now)();
  const nowS = (): number => Math.floor(now() / 1000);
  const replay = opts.replay ?? createReplayCache();
  const perSource = opts.perSource ?? createRateLimiter(ENROL_PER_SOURCE_PER_HOUR, HOUR_MS);
  const perTenant = opts.perTenant ?? createRateLimiter(ENROL_PER_TENANT_PER_HOUR, HOUR_MS);
  // Inspecting or accepting a link: generous (a page reloads), but bounded.
  const perSourceInvite = opts.perSourceInvite ?? createRateLimiter(INVITE_PER_SOURCE_PER_HOUR, HOUR_MS);
  const leasePolicy = opts.leasePolicy ?? DEFAULT_LEASE_POLICY;
  const idleS = opts.sessionIdleS ?? SESSION_IDLE_S;
  const maxS = opts.sessionMaxS ?? SESSION_MAX_S;
  const cacheMs = opts.revocationCacheMs ?? 5_000;
  const alert = (a: IdentityAlert): void => {
    if (opts.onAlert) opts.onAlert(a);
    else console.error(`[identity] ALERT ${a.kind} tenant=${a.tenantId} device=${a.deviceId ?? '-'}: ${a.detail}`);
  };

  // ------------------------------------------------------------------------
  // Device resolution — from a PROVEN key to (tenant, device row)
  // ------------------------------------------------------------------------

  async function resolveProvenDevice(proof: VerifiedProof): Promise<{ tenantId: string; device: DeviceRow }> {
    const route = await opts.preTenant.withoutTenant(async (tx) => {
      const r = await tx.query<{ tenant_id: string; device_id: string }>(
        `select tenant_id, device_id from platform.resolve_device_key($1)`,
        [proof.jkt],
      );
      return r.rows[0];
    });
    if (!route) throw new IdentityError(401, 'device_not_enrolled', 'this device key is not enrolled');
    const device = await opts.runner.withTenant(route.tenant_id, async (tx) => loadDevice(tx, route.device_id));
    // Belt and braces: the route and the registry must agree on the key.
    if (!device || device.jkt !== proof.jkt) {
      throw new IdentityError(401, 'device_not_enrolled', 'this device key is not enrolled');
    }
    return { tenantId: route.tenant_id, device };
  }

  async function loadDevice(tx: Queryable, deviceId: string): Promise<DeviceRow | undefined> {
    const r = await tx.query<DeviceRow>(
      `select id, jkt, status, retired_reason, drain_opened_at::text, label, form_factor
         from app.device where id = $1`,
      [deviceId],
    );
    return r.rows[0];
  }

  /** The 423 body for a retired device, opening its drain clock on first contact. */
  async function revokedBody(tenantId: string, device: DeviceRow): Promise<DeviceRevokedBody> {
    if (device.retired_reason === 'stolen') {
      return { error: 'LOCKED', reason: 'device_revoked', drain: 'refused', drainUntil: null };
    }
    const opened = await opts.runner.withTenant(tenantId, async (tx) => {
      const r = await tx.query<{ opened: string }>(
        `update app.device set drain_opened_at = coalesce(drain_opened_at, transaction_timestamp())
          where id = $1 returning extract(epoch from drain_opened_at)::bigint::text as opened`,
        [device.id],
      );
      return Number(r.rows[0]?.opened ?? nowS());
    });
    return { error: 'LOCKED', reason: 'device_revoked', drain: 'allowed', drainUntil: opened + DRAIN_WINDOW_S };
  }

  async function refuseUnlessActive(tenantId: string, device: DeviceRow): Promise<void> {
    if (device.status === 'retired') {
      const body = await revokedBody(tenantId, device);
      throw new IdentityError(423, 'device_revoked', 'this device has been revoked', body);
    }
    if (device.status === 'suspended') {
      throw new IdentityError(403, 'device_suspended', 'this device is suspended');
    }
  }

  /**
   * A tenant the operator has SUSPENDED (or that has been offboarded) signs
   * nobody in, refreshes nothing and enrols nothing. Read under the tenant's
   * own RLS — app_user sees exactly its own registry row. Nothing on a device
   * is lost: its outbox waits, and uploads resume on reactivation. The
   * revoked-device drain is deliberately NOT gated: data must never be lost.
   */
  async function tenantClosed(tx: Queryable): Promise<boolean> {
    const r = await tx.query<{ status: string }>(`select status from platform.tenant where id = app.current_tenant()`);
    const status = r.rows[0]?.status;
    return status === undefined || TENANT_CLOSED.has(status);
  }

  async function refuseIfTenantClosed(tenantId: string): Promise<void> {
    if (await opts.runner.withTenant(tenantId, tenantClosed)) {
      throw new IdentityError(403, 'tenant_suspended', TENANT_SUSPENDED_MESSAGE);
    }
  }

  /**
   * Everything a NEWLY ENROLLED device row needs, whichever credential let it
   * in — an enrolment code or the owner's onboarding link: the device, its
   * location ceiling, and the pre-tenant key route.
   */
  async function insertEnrolledDevice(
    atx: Queryable,
    d: {
      tenantId: string;
      deviceId: string;
      writeId: string;
      label: string;
      formFactor: string;
      publicJwk: unknown;
      jkt: string;
      enrolledBy: string;
      enrolmentCodeId: string | null;
      appVersion: string | null;
      locationId: string | null;
    },
  ): Promise<void> {
    await atx.query(
      `insert into app.device
         (tenant_id, id, write_id, hlc, label, form_factor, public_jwk, jkt, status,
          enrolled_by, enrolment_code_id, app_version, last_seen_at)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'active',$9,$10,$11, transaction_timestamp())`,
      [
        d.tenantId, d.deviceId, d.writeId, opts.clock.next(), d.label, d.formFactor,
        JSON.stringify(d.publicJwk), d.jkt, d.enrolledBy, d.enrolmentCodeId, d.appVersion,
      ],
    );
    if (d.locationId !== null) {
      await atx.query(
        `insert into app.device_location_scope
           (tenant_id, id, write_id, hlc, device_id, location_id, added_by)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [
          d.tenantId, deterministicUuid(d.deviceId, 'dls', d.locationId), d.writeId,
          opts.clock.next(), d.deviceId, d.locationId, d.enrolledBy,
        ],
      );
    }
    await atx.query(`select platform.register_device_key($1, $2)`, [d.jkt, d.deviceId]);
  }

  /** Resolve an invite token to (tenant, invite id) through the pre-tenant route. */
  async function routeInvite(token: string): Promise<{ tenantId: string; inviteId: string; hash: Buffer }> {
    const hash = hashInviteToken(token);
    const route = await opts.preTenant.withoutTenant(async (tx) => {
      const r = await tx.query<{ tenant_id: string; invite_id: string }>(
        `select tenant_id, invite_id from platform.resolve_account_invite($1)`,
        [hash],
      );
      return r.rows[0];
    });
    if (!route) throw new IdentityError(404, 'invite_unknown', 'that link is not recognised — ask for a new one');
    return { tenantId: route.tenant_id, inviteId: route.invite_id, hash };
  }

  function inviteGone(invite: { consumed: boolean; expired: boolean }): never {
    if (invite.consumed) throw new IdentityError(409, 'invite_used', 'that link has already been used — ask for a new one');
    throw new IdentityError(410, 'invite_expired', 'that link has expired — ask for a new one');
  }

  // ------------------------------------------------------------------------
  // Scope and lease — what this session may act at, and hold offline
  // ------------------------------------------------------------------------

  /** Device ceiling nodes the user's scope covers (unexpanded). */
  async function sessionLocations(tx: Queryable, deviceId: string, userId: string): Promise<string[]> {
    const r = await tx.query<{ location_id: string }>(
      `select distinct dls.location_id
         from app.device_location_scope dls
         join app.user_location_scope uls
           on uls.tenant_id = dls.tenant_id and uls.location_id = dls.location_id and uls.user_id = $2
        where dls.device_id = $1 and dls.deleted_at is null
        order by dls.location_id`,
      [deviceId, userId],
    );
    return r.rows.map((x) => x.location_id);
  }

  async function buildLease(tenantId: string, deviceId: string, userId: string): Promise<LeaseEnvelope> {
    const { scope, grants, modes } = await opts.runner.withTenant(tenantId, async (tx) => {
      const scopeRows = await tx.query<{ location_id: string }>(
        `select location_id from app.device_sync_location_scope
          where device_id = $1 and user_id = $2 order by location_id`,
        [deviceId, userId],
      );
      const scope = scopeRows.rows.map((r) => r.location_id);
      const grantRows = scope.length === 0
        ? { rows: [] as { permission_code: string; location_id: string }[] }
        : await tx.query<{ permission_code: string; location_id: string }>(
            `select distinct permission_code, location_id from app.effective_permission
              where user_id = $1 and location_id = any($2::uuid[])`,
            [userId, scope],
          );
      const modeRows = await tx.query<{ code: string; offline_mode: OfflineMode }>(
        `select code, offline_mode from platform.permission`,
      );
      return {
        scope,
        grants: grantRows.rows.map((g) => ({ code: g.permission_code, locationId: g.location_id })),
        modes: new Map(modeRows.rows.map((m) => [m.code, m.offline_mode] as const)),
      };
    });
    const claims = leaseClaimsFor(
      { tid: tenantId, sub: userId, did: deviceId, scope, grants, offlineModes: modes },
      leasePolicy,
      nowS(),
    );
    return signLease(opts.leaseKeys, opts.issuer, claims);
  }

  // ------------------------------------------------------------------------
  // Sessions
  // ------------------------------------------------------------------------

  function newRefreshSecret(): { secret: string; hash: Buffer } {
    const secret = randomBytes(32).toString('base64url');
    return { secret, hash: sha256(secret) };
  }

  async function issueSession(
    tenantId: string,
    device: DeviceRow,
    user: { id: string; display_name: string },
    sessionId: string,
    refreshSecret: string,
  ): Promise<SessionResponse> {
    const access = await mintAccessToken(opts.signing, opts.issuer, {
      tid: tenantId,
      sub: user.id,
      did: device.id,
      sid: sessionId,
      jti: uuidv7(),
      cnf: { jkt: device.jkt },
    }, { nowS: nowS() });
    const locationIds = await opts.runner.withTenant(tenantId, (tx) => sessionLocations(tx, device.id, user.id));
    const lease = await buildLease(tenantId, device.id, user.id);
    return {
      accessToken: access.token,
      accessExpiresAt: access.expiresAtS,
      refreshToken: `${sessionId}.${refreshSecret}`,
      sessionId,
      userId: user.id,
      displayName: user.display_name,
      deviceId: device.id,
      tenantId,
      locationIds,
      lease,
    };
  }

  // ------------------------------------------------------------------------
  // Per-request revocation check (§2.2 step 4) — Postgres is the store
  // ------------------------------------------------------------------------

  type Liveness =
    | { kind: 'ok'; locationIds: string[] }
    | { kind: 'retired'; device: DeviceRow }
    | { kind: 'suspended' }
    | { kind: 'tenant_closed' }
    | { kind: 'session_dead'; why: string };

  const livenessCache = new Map<string, { at: number; value: Liveness }>();

  async function liveness(tenantId: string, deviceId: string, sessionId: string, userId: string): Promise<Liveness> {
    const key = `${tenantId}:${deviceId}:${sessionId}`;
    const hit = livenessCache.get(key);
    if (hit && now() - hit.at < cacheMs) return hit.value;
    let value: Liveness;
    try {
      value = await opts.runner.withTenant(tenantId, async (tx) => {
        if (await tenantClosed(tx)) return { kind: 'tenant_closed' } as const;
        const device = await loadDevice(tx, deviceId);
        if (!device) return { kind: 'session_dead', why: 'unknown device' } as const;
        if (device.status === 'retired') return { kind: 'retired', device } as const;
        if (device.status === 'suspended') return { kind: 'suspended' } as const;
        const s = await tx.query<{ revoked: boolean; expired: boolean; user_status: string; user_id: string }>(
          `select (s.revoked_at is not null) as revoked,
                  (s.expires_at <= transaction_timestamp()) as expired,
                  ua.status as user_status, s.user_id
             from app.device_session s
             join app.user_account ua on ua.tenant_id = s.tenant_id and ua.id = s.user_id
            where s.id = $1 and s.device_id = $2 and ua.deleted_at is null`,
          [sessionId, deviceId],
        );
        const row = s.rows[0];
        if (!row) return { kind: 'session_dead', why: 'unknown session' } as const;
        if (row.user_id !== userId) return { kind: 'session_dead', why: 'session/user mismatch' } as const;
        if (row.revoked) return { kind: 'session_dead', why: 'session revoked' } as const;
        if (row.expired) return { kind: 'session_dead', why: 'session expired' } as const;
        if (row.user_status !== 'ACTIVE') return { kind: 'session_dead', why: 'user not active' } as const;
        // The device ceiling, closure-expanded: where this session may WRITE
        // (assertLocationInScope). The permission check decides the rest.
        const locs = await tx.query<{ location_id: string }>(
          `select distinct lc.descendant_id as location_id
             from app.device_location_scope dls
             join app.location_closure lc
               on lc.tenant_id = dls.tenant_id and lc.ancestor_id = dls.location_id
            where dls.device_id = $1 and dls.deleted_at is null`,
          [deviceId],
        );
        return { kind: 'ok', locationIds: locs.rows.map((r) => r.location_id) } as const;
      });
    } catch (err) {
      // §2.2 step 4: a fail-open revocation check is not a revocation check.
      throw new IdentityError(
        503,
        'revocation_unavailable',
        `the revocation store could not be read — refused, not admitted (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    livenessCache.set(key, { at: now(), value });
    if (livenessCache.size > 20_000) {
      for (const [k, v] of livenessCache) if (now() - v.at >= cacheMs) livenessCache.delete(k);
    }
    return value;
  }

  async function proveDevice(req: RequestProof, accessToken?: string): Promise<VerifiedProof> {
    if (!req.dpop) throw new IdentityError(401, 'dpop_required', 'a DPoP proof from the enrolled device key is required');
    try {
      return await verifyDpopProof(req.dpop, {
        method: req.method,
        url: req.url,
        accessToken,
        replay,
        nowS: nowS(),
      });
    } catch (err) {
      if (err instanceof DpopRejected) throw new IdentityError(401, 'dpop_invalid', err.message);
      throw err;
    }
  }

  // ------------------------------------------------------------------------
  // The service
  // ------------------------------------------------------------------------

  return {
    issuer: opts.issuer,
    jwks: () => opts.signing.jwks(),
    leaseJwks: () => opts.leaseKeys.jwks(),

    // The SUBJECT namespace, which is what a new user's subject is recorded under.
    oidcIssuer: () => (opts.oidc ? opts.oidc.config.subjectIssuer ?? opts.oidc.config.issuer : null),

    async authConfig() {
      if (!opts.oidc) return { oidc: null };
      const d = await opts.oidc.verifier.discovery();
      return {
        oidc: {
          issuer: opts.oidc.config.issuer,
          clientId: opts.oidc.config.clientId,
          authorizationEndpoint: d.authorizationEndpoint,
          tokenEndpoint: d.tokenEndpoint,
          scope: opts.oidc.config.scope ?? 'openid',
          accountUrl: opts.oidc.config.accountUrl ?? null,
        },
      };
    },

    proveDevice: (req) => proveDevice(req),

    // ---------------------------------------------------------------- enrol
    async enrol(req, proof, source) {
      if (!perSource.hit(`src:${source}`, now())) {
        throw new IdentityError(429, 'enrolment_rate_limited', 'too many enrolment attempts from this source — wait an hour');
      }
      const normalised = normaliseEnrolmentCode(req.code);
      if (normalised === null) {
        throw new IdentityError(400, 'enrolment_code_malformed', 'an enrolment code is 8 letters and digits');
      }
      // The proof must come from the key being registered: otherwise anyone
      // holding a code could enrol SOMEBODY ELSE'S public key.
      const registering = await calculateJwkThumbprint(req.publicJwk, 'sha256');
      if (registering !== proof.jkt) {
        throw new IdentityError(400, 'enrolment_key_mismatch', 'the DPoP proof was not signed by the key being enrolled');
      }

      const codeHash = hashEnrolmentCode(normalised);
      const claim = await opts.preTenant.withoutTenant(async (tx) => {
        const r = await tx.query<{ tenant_id: string; code_id: string; expires_at: Date | string; first_claim: boolean }>(
          `select tenant_id, code_id, expires_at, first_claim from platform.claim_enrolment_code($1)`,
          [codeHash],
        );
        return r.rows[0];
      });
      if (!claim) {
        throw new IdentityError(404, 'enrolment_code_unknown', 'that enrolment code is not recognised');
      }
      const tenantId = claim.tenant_id;

      if (!perTenant.hit(`tenant:${tenantId}`, now())) {
        alert({
          kind: 'enrolment_rate_limit',
          tenantId,
          detail: `more than ${ENROL_PER_TENANT_PER_HOUR} enrolment redemptions in an hour`,
        });
        throw new IdentityError(429, 'enrolment_rate_limited', 'too many enrolments for this business this hour');
      }
      await refuseIfTenantClosed(tenantId);

      // Recording a refusal is its own small unit of work, so the burn and the
      // audit row survive the request failing.
      const refuse = async (reason: string, status: 409 | 410, message: string): Promise<never> => {
        await opts.runner.withTenant(tenantId, async (tx) => {
          const w = await serverWrite(tx, opts.clock, { tenantId, op: 'device.enrol_refused' });
          await tx.query(
            `update app.device_enrolment_code
                set consumed_at = coalesce(consumed_at, transaction_timestamp()),
                    outcome = coalesce(outcome, 'refused'), updated_at = transaction_timestamp()
              where id = $1 and outcome is distinct from 'enrolled'`,
            [claim.code_id],
          );
          await recordIdentityEvent(tx, opts.clock, {
            tenantId,
            writeId: w,
            eventClass: 'denial',
            actorKind: 'device',
            action: 'enrolment_code.redeem',
            subjectTable: 'device_enrolment_code',
            subjectId: claim.code_id,
            reasonCode: reason,
            after: { jkt: proof.jkt },
          });
        });
        throw new IdentityError(status, reason, message);
      };

      if (!claim.first_claim) {
        // Either a retry of the SAME request (the response was lost on 2G) —
        // which replays — or a second attempt at a burned code, which never does.
        const isRetry = await opts.runner.withTenant(tenantId, async (tx) => {
          const r = await tx.query(`select 1 from app.write_log where id = $1`, [req.idempotencyKey]);
          return r.rows.length > 0;
        });
        if (!isRetry) {
          return refuse('enrolment_code_used', 409, 'that enrolment code has already been used — ask for a new one');
        }
      } else if (new Date(claim.expires_at).getTime() <= now()) {
        return refuse('enrolment_code_expired', 410, 'that enrolment code has expired — ask for a new one');
      }

      const deviceId = deterministicUuid(req.idempotencyKey, 'device');
      const code = await opts.runner.withTenant(tenantId, async (tx) => {
        const r = await tx.query<{ issued_by: string; location_id: string | null; label: string; form_factor: string }>(
          `select issued_by, location_id, label, form_factor from app.device_enrolment_code where id = $1`,
          [claim.code_id],
        );
        return r.rows[0];
      });
      if (!code) throw new IdentityError(404, 'enrolment_code_unknown', 'that enrolment code is not recognised');

      const result = await runIdempotent<JsonValue>(
        { runner: opts.runner, clock: opts.clock },
        // The device performs the write under the authority of the person who
        // issued the code — that person is `enrolled_by`, and the write's user.
        { tenantId, userId: code.issued_by, deviceId },
        { op: 'device.enrol', idempotencyKey: req.idempotencyKey, locationId: code.location_id },
        { jkt: proof.jkt, codeId: claim.code_id, appVersion: req.appVersion ?? null },
        async (tx) => {
          const live = await tx.query<{ consumed_at: string | null; ok_location: boolean }>(
            `select c.consumed_at::text,
                    (c.location_id is null or exists (
                       select 1 from app.location l
                        where l.id = c.location_id and l.deleted_at is null and l.is_active)) as ok_location
               from app.device_enrolment_code c where c.id = $1`,
            [claim.code_id],
          );
          const row = live.rows[0];
          if (!row || row.consumed_at !== null) {
            throw new IdentityError(409, 'enrolment_code_used', 'that enrolment code has already been used');
          }
          if (!row.ok_location) {
            throw new IdentityError(409, 'enrolment_location_inactive', 'the location this code names is no longer active');
          }
          const response: EnrolResponse = {
            deviceId,
            tenantId,
            label: code.label,
            formFactor: code.form_factor as EnrolResponse['formFactor'],
            locationIds: code.location_id === null ? [] : [code.location_id],
          };
          return {
            response: response as unknown as JsonValue,
            apply: async (atx) => {
              // The code is consumed BEFORE the device row exists, so the
              // device trigger (0036) sees the order the audit trail tells.
              await atx.query(
                `update app.device_enrolment_code
                    set consumed_at = transaction_timestamp(), outcome = 'enrolled', device_id = $2,
                        updated_at = transaction_timestamp()
                  where id = $1`,
                [claim.code_id, deviceId],
              );
              await insertEnrolledDevice(atx, {
                tenantId,
                deviceId,
                writeId: req.idempotencyKey,
                label: code.label,
                formFactor: code.form_factor,
                publicJwk: req.publicJwk,
                jkt: proof.jkt,
                enrolledBy: code.issued_by,
                enrolmentCodeId: claim.code_id,
                appVersion: req.appVersion ?? null,
                locationId: code.location_id,
              });
              await recordIdentityEvent(atx, opts.clock, {
                tenantId,
                writeId: req.idempotencyKey,
                eventClass: 'write',
                actorKind: 'device',
                actorUserId: code.issued_by,
                actorDeviceId: deviceId,
                action: 'device.enrol',
                permissionUsed: 'admin.device.enrol',
                subjectTable: 'device',
                subjectId: deviceId,
                after: {
                  label: code.label,
                  formFactor: code.form_factor,
                  jkt: proof.jkt,
                  locationId: code.location_id,
                  enrolmentCodeId: claim.code_id,
                },
              });
            },
          };
        },
      ).catch((err: unknown) => {
        if (err instanceof IdentityError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/device_key_route_pkey|duplicate key/.test(msg)) {
          throw new IdentityError(409, 'device_key_already_enrolled', 'this device key is already enrolled — generate a new one');
        }
        throw err;
      });
      return result.response as unknown as EnrolResponse;
    },

    // ------------------------------------------------------------ invites
    async inspectInvite(token, source) {
      if (!perSourceInvite.hit(`inv:${source}`, now())) {
        throw new IdentityError(429, 'invite_rate_limited', 'too many attempts from this source — wait an hour');
      }
      const route = await routeInvite(token);
      return opts.runner.withTenant(route.tenantId, async (tx) => {
        const invite = await loadInvite(tx, route.inviteId, route.hash);
        if (!invite) throw new IdentityError(404, 'invite_unknown', 'that link is not recognised — ask for a new one');
        if (invite.consumed || invite.expired) inviteGone(invite);
        if (await tenantClosed(tx)) throw new IdentityError(403, 'tenant_suspended', TENANT_SUSPENDED_MESSAGE);
        const r = await tx.query<{ legal_name: string; display_name: string; email: string | null }>(
          `select t.legal_name, u.display_name, u.email
             from platform.tenant t, app.user_account u
            where t.id = app.current_tenant() and u.id = $1`,
          [invite.user_id],
        );
        const row = r.rows[0];
        if (!row) throw new IdentityError(404, 'invite_unknown', 'that link is not recognised — ask for a new one');
        return {
          purpose: invite.purpose,
          companyName: row.legal_name,
          displayName: row.display_name,
          emailMasked: maskEmail(row.email),
          expiresAt: new Date(invite.expires_at).toISOString(),
          device:
            invite.purpose === 'tenant_owner' && invite.device_label && invite.device_form_factor
              ? { label: invite.device_label, formFactor: invite.device_form_factor }
              : null,
        };
      });
    },

    async enrolByInvite(req, proof, source) {
      if (!perSource.hit(`src:${source}`, now())) {
        throw new IdentityError(429, 'enrolment_rate_limited', 'too many enrolment attempts from this source — wait an hour');
      }
      // The proof must come from the key being registered, as for a code.
      const registering = await calculateJwkThumbprint(req.publicJwk, 'sha256');
      if (registering !== proof.jkt) {
        throw new IdentityError(400, 'enrolment_key_mismatch', 'the DPoP proof was not signed by the key being enrolled');
      }
      const route = await routeInvite(req.token);
      const tenantId = route.tenantId;
      if (!perTenant.hit(`tenant:${tenantId}`, now())) {
        throw new IdentityError(429, 'enrolment_rate_limited', 'too many enrolments for this business this hour');
      }
      await refuseIfTenantClosed(tenantId);

      const pre = await opts.runner.withTenant(tenantId, async (tx) => {
        const invite = await loadInvite(tx, route.inviteId, route.hash);
        // A staff link never enrols a device; it answers exactly as an unknown one.
        if (!invite || invite.purpose !== 'tenant_owner') return null;
        const retry = await tx.query(`select 1 from app.write_log where id = $1`, [req.idempotencyKey]);
        return { invite, isRetry: retry.rows.length > 0 };
      });
      if (!pre) throw new IdentityError(404, 'invite_unknown', 'that link is not recognised — ask for a new one');
      // A retry of the SAME request (the response was lost) replays below; any
      // other use of a spent or lapsed link is refused here.
      if (!pre.isRetry && (pre.invite.consumed || pre.invite.expired)) inviteGone(pre.invite);

      const invite = pre.invite;
      const deviceId = deterministicUuid(req.idempotencyKey, 'device');
      const result = await runIdempotent<JsonValue>(
        { runner: opts.runner, clock: opts.clock },
        // The device enrols under the authority of the person the link names:
        // the owner is `enrolled_by`, and the write's user.
        { tenantId, userId: invite.user_id, deviceId },
        { op: 'device.enrol', idempotencyKey: req.idempotencyKey, locationId: invite.device_location_id },
        { jkt: proof.jkt, inviteId: invite.id, appVersion: req.appVersion ?? null },
        async (tx) => {
          // THE ONE-TIME INVARIANT. Two people opening the link at once
          // serialise here, and the second finds a device (or a spent link).
          await tx.query(
            `select pg_advisory_xact_lock(hashtextextended('erp:first-device:' || app.current_tenant()::text, 0))`,
          );
          const live = await tx.query<{ consumed: boolean; expired: boolean; devices: string; ok_location: boolean }>(
            `select (i.consumed_at is not null) as consumed,
                    (i.expires_at <= transaction_timestamp()) as expired,
                    (select count(*) from app.device)::text as devices,
                    (i.device_location_id is null or exists (
                       select 1 from app.location l
                        where l.id = i.device_location_id and l.deleted_at is null and l.is_active)) as ok_location
               from app.account_invite i where i.id = $1 for update`,
            [invite.id],
          );
          const row = live.rows[0];
          if (!row) throw new IdentityError(404, 'invite_unknown', 'that link is not recognised — ask for a new one');
          if (row.consumed || Number(row.devices) > 0) {
            throw new IdentityError(409, 'invite_used', 'that link has already been used — ask for a new one');
          }
          if (row.expired) throw new IdentityError(410, 'invite_expired', 'that link has expired — ask for a new one');
          if (!row.ok_location) {
            throw new IdentityError(409, 'enrolment_location_inactive', 'the location this link names is no longer active');
          }
          const response: EnrolResponse = {
            deviceId,
            tenantId,
            label: invite.device_label!,
            formFactor: invite.device_form_factor!,
            locationIds: invite.device_location_id === null ? [] : [invite.device_location_id],
          };
          return {
            response: response as unknown as JsonValue,
            apply: async (atx) => {
              // Redeemed BEFORE the device exists, so the device trigger
              // (0036) finds no live owner link left to supersede.
              await atx.query(
                `update app.account_invite
                    set consumed_at = transaction_timestamp(), outcome = 'redeemed', device_id = $2,
                        updated_at = transaction_timestamp()
                  where id = $1`,
                [invite.id, deviceId],
              );
              await insertEnrolledDevice(atx, {
                tenantId,
                deviceId,
                writeId: req.idempotencyKey,
                label: invite.device_label!,
                formFactor: invite.device_form_factor!,
                publicJwk: req.publicJwk,
                jkt: proof.jkt,
                enrolledBy: invite.user_id,
                enrolmentCodeId: null,
                appVersion: req.appVersion ?? null,
                locationId: invite.device_location_id,
              });
              await recordIdentityEvent(atx, opts.clock, {
                tenantId,
                writeId: req.idempotencyKey,
                eventClass: 'write',
                actorKind: 'device',
                actorUserId: invite.user_id,
                actorDeviceId: deviceId,
                action: 'device.enrol',
                permissionUsed: 'admin.device.enrol',
                subjectTable: 'device',
                subjectId: deviceId,
                after: {
                  label: invite.device_label,
                  formFactor: invite.device_form_factor,
                  jkt: proof.jkt,
                  locationId: invite.device_location_id,
                  accountInviteId: invite.id,
                },
              });
            },
          };
        },
      ).catch((err: unknown) => {
        if (err instanceof IdentityError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/device_key_route_pkey|device_jkt_uq/.test(msg)) {
          throw new IdentityError(409, 'device_key_already_enrolled', 'this device key is already enrolled — generate a new one');
        }
        throw err;
      });
      return result.response as unknown as EnrolResponse;
    },

    async acceptStaffInvite(token, source) {
      if (!perSourceInvite.hit(`inv:${source}`, now())) {
        throw new IdentityError(429, 'invite_rate_limited', 'too many attempts from this source — wait an hour');
      }
      const idp = opts.idp;
      if (!idp) throw new IdentityError(503, 'idp_not_configured', 'account set-up is not configured on this server');
      const route = await routeInvite(token);
      const tenantId = route.tenantId;
      await refuseIfTenantClosed(tenantId);

      // Claim the link first, in its own unit of work, so two taps cannot both
      // draw a set-up code. If the IdP then fails, the claim is undone.
      const claimed = await opts.runner.withTenant(tenantId, async (tx) => {
        const invite = await loadInvite(tx, route.inviteId, route.hash);
        if (!invite || invite.purpose !== 'staff') return { kind: 'unknown' } as const;
        if (invite.consumed || invite.expired) return { kind: 'gone', invite } as const;
        const u = await tx.query<{ subject_issuer: string | null; subject_ref: string | null; status: string; signed_in: boolean }>(
          `select u.subject_issuer, u.subject_ref, u.status,
                  exists (select 1 from app.device_session s where s.user_id = u.id) as signed_in
             from app.user_account u where u.id = $1 and u.deleted_at is null`,
          [invite.user_id],
        );
        const user = u.rows[0];
        if (!user || user.status !== 'ACTIVE' || !user.subject_ref || user.subject_issuer !== idp.issuer) {
          return { kind: 'not_applicable' } as const;
        }
        if (user.signed_in) return { kind: 'already_set_up' } as const;
        const upd = await tx.query(
          `update app.account_invite
              set consumed_at = transaction_timestamp(), outcome = 'redeemed', updated_at = transaction_timestamp()
            where id = $1 and consumed_at is null returning id`,
          [invite.id],
        );
        if (upd.rows.length === 0) return { kind: 'gone', invite: { consumed: true, expired: false } } as const;
        const w = await serverWrite(tx, opts.clock, { tenantId, op: 'account_invite.accept', userId: invite.user_id });
        await recordIdentityEvent(tx, opts.clock, {
          tenantId,
          writeId: w,
          eventClass: 'write',
          actorKind: 'user',
          actorUserId: invite.user_id,
          action: 'account_invite.accept',
          subjectTable: 'account_invite',
          subjectId: invite.id,
        });
        return { kind: 'claimed', inviteId: invite.id, subject: user.subject_ref } as const;
      });
      switch (claimed.kind) {
        case 'unknown':
          throw new IdentityError(404, 'invite_unknown', 'that link is not recognised — ask for a new one');
        case 'gone':
          return inviteGone(claimed.invite);
        case 'not_applicable':
          throw new IdentityError(409, 'invite_not_applicable', 'this link cannot set up a sign-in — ask your administrator for a new one');
        case 'already_set_up':
          throw new IdentityError(409, 'account_already_set_up', 'this person has already set up their sign-in — sign in instead');
        case 'claimed':
          break;
      }

      const release = async (): Promise<void> => {
        await opts.runner.withTenant(tenantId, (tx) =>
          tx.query(
            `update app.account_invite set consumed_at = null, outcome = null, updated_at = transaction_timestamp()
              where id = $1 and outcome = 'redeemed'`,
            [claimed.inviteId],
          ),
        );
      };
      try {
        const person = await idp.getUser(claimed.subject);
        if (person?.hasPassword) {
          await release();
          throw new IdentityError(409, 'account_already_set_up', 'this person has already set up their sign-in — sign in instead');
        }
        if (!person || !isPlaceholderEmail(person.email)) {
          // An email identity is set up ONLY from its mailbox (D4 rule 4).
          await release();
          throw new IdentityError(409, 'invite_not_applicable', 'this person sets up their sign-in from the email we sent them');
        }
        return { setupUrl: await idp.issueSetupLink(claimed.subject) };
      } catch (err) {
        if (err instanceof IdentityError) throw err;
        await release();
        if (err instanceof IdpUnavailable) {
          throw new IdentityError(503, 'idp_unavailable', 'the sign-in provider could not be reached — try again');
        }
        throw new IdentityError(409, 'invite_not_applicable', 'this link cannot set up a sign-in — ask your administrator for a new one');
      }
    },

    // -------------------------------------------------------------- sign in
    async signIn(req, proof) {
      if (!opts.oidc) throw new IdentityError(503, 'oidc_not_configured', 'sign-in is not configured on this server');
      // The nonce binds the id_token to THIS key: `${jkt}.${random}`.
      if (!req.nonce.startsWith(`${proof.jkt}.`)) {
        throw new IdentityError(400, 'nonce_not_bound', 'the sign-in nonce is not bound to this device key');
      }
      const { tenantId, device } = await resolveProvenDevice(proof);
      await refuseUnlessActive(tenantId, device);
      await refuseIfTenantClosed(tenantId);

      // Only an ENROLLED, ACTIVE device gets as far as the IdP: the API is not
      // an open relay to the token endpoint.
      let idToken: string;
      if ('code' in req) {
        let tokenEndpoint: string;
        try {
          tokenEndpoint = (await opts.oidc.verifier.discovery()).tokenEndpoint;
        } catch {
          throw new IdentityError(503, 'oidc_unavailable', 'the sign-in provider could not be reached — try again');
        }
        try {
          idToken = await exchangeCode(
            tokenEndpoint,
            { code: req.code, codeVerifier: req.codeVerifier, redirectUri: req.redirectUri, clientId: opts.oidc.config.clientId },
            opts.fetchFn,
          );
        } catch (err) {
          if (err instanceof CodeExchangeFailed && !err.unavailable) {
            throw new IdentityError(401, 'code_exchange_failed', err.message);
          }
          throw new IdentityError(503, 'oidc_unavailable', 'the sign-in provider could not be reached — try again');
        }
      } else {
        idToken = req.idToken;
      }

      let subject: { issuer: string; subject: string; amr: readonly string[] };
      try {
        subject = await opts.oidc.verifier.verify(idToken, req.nonce, nowS());
      } catch (err) {
        throw new IdentityError(401, 'id_token_invalid', err instanceof Error ? err.message : String(err));
      }
      if (!replay.claim(`nonce:${req.nonce}`, now() + 15 * 60 * 1000)) {
        throw new IdentityError(401, 'id_token_replayed', 'this sign-in has already been used');
      }

      const { secret, hash } = newRefreshSecret();
      const sessionId = uuidv7();
      const secondFactor = secondFactorProved(subject.amr);
      const user = await opts.runner.withTenant(tenantId, async (tx) => {
        const u = await tx.query<{ id: string; display_name: string; status: string }>(
          `select id, display_name, status from app.user_account
            where subject_issuer = $1 and subject_ref = $2 and deleted_at is null`,
          [subject.issuer, subject.subject],
        );
        const row = u.rows[0];
        if (!row || row.status !== 'ACTIVE') {
          const w = await serverWrite(tx, opts.clock, { tenantId, op: 'auth.sign_in_refused', deviceId: device.id });
          await recordIdentityEvent(tx, opts.clock, {
            tenantId,
            writeId: w,
            eventClass: 'denial',
            actorKind: 'device',
            actorDeviceId: device.id,
            actorUserId: row?.id ?? null,
            action: 'session.sign_in',
            subjectTable: 'user_account',
            subjectId: row?.id ?? null,
            reasonCode: row ? 'user_not_active' : 'no_user_for_subject',
          });
          return null;
        }
        if (!secondFactor && (await needsSecondFactor(tx, row.id))) {
          const w = await serverWrite(tx, opts.clock, { tenantId, op: 'auth.sign_in_refused', deviceId: device.id, userId: row.id });
          await recordIdentityEvent(tx, opts.clock, {
            tenantId,
            writeId: w,
            eventClass: 'denial',
            actorKind: 'device',
            actorDeviceId: device.id,
            actorUserId: row.id,
            action: 'session.sign_in',
            subjectTable: 'user_account',
            subjectId: row.id,
            reasonCode: 'second_factor_required',
          });
          return 'second_factor_required' as const;
        }
        await tx.query(
          `insert into app.device_session (tenant_id, id, device_id, user_id, refresh_hash, expires_at, second_factor)
           values ($1, $2, $3, $4, $5, transaction_timestamp() + ($6 || ' seconds')::interval, $7)`,
          [tenantId, sessionId, device.id, row.id, hash, String(Math.min(idleS, maxS)), secondFactor],
        );
        await tx.query(
          `update app.device set last_authenticated_at = transaction_timestamp(),
                                 last_seen_at = transaction_timestamp()
            where id = $1`,
          [device.id],
        );
        return { id: row.id, display_name: row.display_name };
      });
      if (!user) {
        // One answer for "no such user" and "user disabled": telling a caller
        // which would confirm an account's existence.
        throw new IdentityError(403, 'no_active_user', 'this sign-in is not linked to an active user here');
      }
      if (user === 'second_factor_required') {
        // Only the person who just proved their password at the IdP, on an
        // enrolled device, gets this answer — it tells them nothing new.
        throw new IdentityError(403, 'second_factor_required', SECOND_FACTOR_MESSAGE);
      }
      return issueSession(tenantId, device, user, sessionId, secret);
    },

    // -------------------------------------------------------------- refresh
    async refresh(req, proof) {
      const [sessionId, secret] = req.refreshToken.split('.', 2);
      if (!sessionId || !secret || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
        throw new IdentityError(401, 'refresh_invalid', 'refresh credential is malformed');
      }
      const { tenantId, device } = await resolveProvenDevice(proof);
      await refuseUnlessActive(tenantId, device);
      await refuseIfTenantClosed(tenantId);
      const presented = sha256(secret);
      const next = newRefreshSecret();

      const outcome = await opts.runner.withTenant(tenantId, async (tx) => {
        const r = await tx.query<{
          user_id: string;
          refresh_hash: unknown;
          refresh_prev_hash: unknown;
          revoked: boolean;
          expired: boolean;
          user_status: string;
          display_name: string;
          second_factor: boolean;
        }>(
          `select s.user_id, s.refresh_hash, s.refresh_prev_hash, s.second_factor,
                  (s.revoked_at is not null) as revoked,
                  (s.expires_at <= transaction_timestamp()) as expired,
                  ua.status as user_status, ua.display_name
             from app.device_session s
             join app.user_account ua on ua.tenant_id = s.tenant_id and ua.id = s.user_id
            where s.id = $1 and s.device_id = $2
            for update of s`,
          [sessionId, device.id],
        );
        const s = r.rows[0];
        if (!s) return { kind: 'dead', why: 'unknown session' } as const;
        if (s.revoked) return { kind: 'dead', why: 'session revoked' } as const;
        if (s.expired) return { kind: 'dead', why: 'session expired' } as const;
        if (s.user_status !== 'ACTIVE') {
          await tx.query(
            `update app.device_session set revoked_at = transaction_timestamp(), revoked_reason = 'user_disabled',
                    updated_at = transaction_timestamp() where id = $1`,
            [sessionId],
          );
          return { kind: 'dead', why: 'user not active' } as const;
        }
        if (safeEqual(presented, toBuffer(s.refresh_hash)) && !s.second_factor && (await needsSecondFactor(tx, s.user_id))) {
          // Signed in with a password alone, and has since been given a
          // sensitive permission (or 0035 shipped under them). The session
          // ends; the next sign-in must carry the second factor.
          await tx.query(
            `update app.device_session set revoked_at = transaction_timestamp(), revoked_reason = 'second_factor_required',
                    updated_at = transaction_timestamp() where id = $1`,
            [sessionId],
          );
          const w = await serverWrite(tx, opts.clock, { tenantId, op: 'auth.refresh_refused', deviceId: device.id, userId: s.user_id });
          await recordIdentityEvent(tx, opts.clock, {
            tenantId,
            writeId: w,
            eventClass: 'denial',
            actorKind: 'device',
            actorDeviceId: device.id,
            actorUserId: s.user_id,
            action: 'session.refresh',
            subjectTable: 'device_session',
            subjectId: sessionId,
            reasonCode: 'second_factor_required',
          });
          return { kind: 'second_factor' } as const;
        }
        if (safeEqual(presented, toBuffer(s.refresh_hash))) {
          await tx.query(
            `update app.device_session
                set refresh_prev_hash = refresh_hash, refresh_hash = $2,
                    refresh_count = refresh_count + 1,
                    last_refreshed_at = transaction_timestamp(), updated_at = transaction_timestamp(),
                    expires_at = least(created_at + ($3 || ' seconds')::interval,
                                       transaction_timestamp() + ($4 || ' seconds')::interval)
              where id = $1`,
            [sessionId, next.hash, String(maxS), String(idleS)],
          );
          await tx.query(`update app.device set last_seen_at = transaction_timestamp() where id = $1`, [device.id]);
          return { kind: 'ok', user: { id: s.user_id, display_name: s.display_name } } as const;
        }
        if (safeEqual(presented, toBuffer(s.refresh_prev_hash))) {
          // A credential that was already rotated, presented again: two
          // holders of one secret. The standard response is to kill the
          // session — the legitimate holder signs in again; the copy dies.
          await tx.query(
            `update app.device_session set revoked_at = transaction_timestamp(), revoked_reason = 'refresh_reuse',
                    updated_at = transaction_timestamp() where id = $1`,
            [sessionId],
          );
          const w = await serverWrite(tx, opts.clock, { tenantId, op: 'auth.refresh_reuse', deviceId: device.id, userId: s.user_id });
          await recordIdentityEvent(tx, opts.clock, {
            tenantId,
            writeId: w,
            eventClass: 'denial',
            actorKind: 'device',
            actorDeviceId: device.id,
            actorUserId: s.user_id,
            action: 'session.refresh_reuse',
            subjectTable: 'device_session',
            subjectId: sessionId,
            reasonCode: 'refresh_reuse',
          });
          return { kind: 'reuse', userId: s.user_id } as const;
        }
        return { kind: 'dead', why: 'refresh credential does not match' } as const;
      });

      if (outcome.kind === 'reuse') {
        livenessCache.clear();
        alert({ kind: 'refresh_reuse', tenantId, deviceId: device.id, detail: `session ${sessionId} revoked` });
        throw new IdentityError(401, 'refresh_reused', 'this refresh credential was already used — sign in again');
      }
      if (outcome.kind === 'dead') throw new IdentityError(401, 'refresh_invalid', outcome.why);
      if (outcome.kind === 'second_factor') {
        livenessCache.clear();
        throw new IdentityError(401, 'second_factor_required', SECOND_FACTOR_MESSAGE);
      }
      return issueSession(tenantId, device, outcome.user, sessionId, next.secret);
    },

    // ------------------------------------------------------------- sign out
    async signOut(identity) {
      if (!identity.sessionId) return;
      await opts.runner.withTenant(identity.tenantId, (tx) =>
        tx.query(
          `update app.device_session set revoked_at = coalesce(revoked_at, transaction_timestamp()),
                  revoked_reason = coalesce(revoked_reason, 'signed_out'), updated_at = transaction_timestamp()
            where id = $1 and device_id = $2`,
          [identity.sessionId, identity.deviceId],
        ),
      );
      livenessCache.delete(`${identity.tenantId}:${identity.deviceId}:${identity.sessionId}`);
    },

    // -------------------------------------------------------- authenticate
    async authenticate(accessToken, req) {
      let claims;
      try {
        claims = await verifyAccessToken(opts.signing, opts.issuer, accessToken, { nowS: nowS() });
      } catch (err) {
        if (err instanceof TokenRejected) throw new IdentityError(401, 'token_invalid', err.message);
        throw err;
      }
      const proof = await proveDevice(req, accessToken);
      if (proof.jkt !== claims.cnf.jkt) {
        throw new IdentityError(401, 'dpop_key_mismatch', 'the DPoP proof was not signed by the key this token is bound to');
      }
      const live = await liveness(claims.tid, claims.did, claims.sid, claims.sub);
      switch (live.kind) {
        case 'retired': {
          const body = await revokedBody(claims.tid, live.device);
          throw new IdentityError(423, 'device_revoked', 'this device has been revoked', body);
        }
        case 'suspended':
          throw new IdentityError(403, 'device_suspended', 'this device is suspended');
        case 'tenant_closed':
          throw new IdentityError(403, 'tenant_suspended', TENANT_SUSPENDED_MESSAGE);
        case 'session_dead':
          throw new IdentityError(401, 'session_invalid', live.why);
        case 'ok':
          return {
            tenantId: claims.tid,
            userId: claims.sub,
            // Opaque label, never branched on (CLAUDE.md §2.9). A device
            // session carries no role at all — permissions are resolved per
            // request from the database.
            role: 'device-session',
            locationIds: live.locationIds,
            deviceId: claims.did,
            sessionId: claims.sid,
            platformOperator: false,
            authKind: 'device',
          };
      }
    },

    async syncToken(identity) {
      return mintSyncToken(opts.signing, opts.issuer, {
        tid: identity.tenantId,
        sub: identity.userId,
        did: identity.deviceId,
        jti: uuidv7(),
      }, { nowS: nowS() });
    },

    lease: (identity) => buildLease(identity.tenantId, identity.deviceId, identity.userId),

    forgetDevice(tenantId, deviceId) {
      for (const k of livenessCache.keys()) if (k.startsWith(`${tenantId}:${deviceId}:`)) livenessCache.delete(k);
    },

    // --------------------------------------------------------------- drain
    async drain(proof, ops) {
      const { tenantId, device } = await resolveProvenDevice(proof);
      if (device.status !== 'retired') {
        // A live device uploads through /sync/upload; the drain is for the dead.
        throw new IdentityError(409, 'device_not_revoked', 'the drain is only for a revoked device — use /sync/upload');
      }
      const body = await revokedBody(tenantId, device);
      if (body.drain === 'refused') {
        throw new IdentityError(423, 'device_revoked', 'this device was reported stolen — wipe now', body);
      }
      if (body.drainUntil !== null && nowS() > body.drainUntil) {
        throw new IdentityError(410, 'drain_window_closed', 'the drain window for this device has closed');
      }
      const locationIds = await opts.runner.withTenant(tenantId, async (tx) =>
        (
          await tx.query<{ location_id: string }>(
            `select location_id from app.device_location_scope where device_id = $1 order by created_at`,
            [device.id],
          )
        ).rows.map((r) => r.location_id),
      );

      const acks: DrainResponse['acks'] = [];
      for (const op of ops) {
        acks.push(
          await opts.runner.withTenant(tenantId, async (tx) => {
            // Idempotent on the op's own key — the same registry every write
            // uses. A key the server ALREADY HAS was applied before revocation
            // (the ack was lost): it is in the books, there is nothing to review.
            const seen = await tx.query<{ op: string; response_body: { reviewId?: string } | null }>(
              `select op, response_body from app.write_log where id = $1`,
              [op.idempotency_key],
            );
            const prior = seen.rows[0];
            if (prior) {
              return {
                key: op.idempotency_key,
                status: 'duplicate' as const,
                ...(prior.op === 'sync.revoked_drain' && prior.response_body?.reviewId
                  ? { reviewId: prior.response_body.reviewId }
                  : {}),
              };
            }
            const reviewId = deterministicUuid(op.idempotency_key, 'revoked-drain-review');
            const hlc = opts.clock.next();
            // Strip any tenant spelling from the payload before it is stored —
            // a review is evidence, and evidence must not carry a forged tenant.
            const payload: Record<string, unknown> = { ...op.payload };
            for (const k of ['tenant_id', 'tenantId', 'tid']) delete payload[k];
            await tx.query(
              `insert into app.write_log
                 (tenant_id, id, origin, hlc, claimed_hlc, device_id, op, schema_version,
                  request_hash, response_body, client_wall_at)
               values ($1,$2,'SERVER',$3,$4,$5,'sync.revoked_drain',1,$6,$7::jsonb,$8)`,
              [
                tenantId, op.idempotency_key, hlc,
                op.claimed_hlc && /^[0-9]{13}-[0-9]{5}-[0-9a-f]{32}$/.test(op.claimed_hlc) ? op.claimed_hlc : null,
                device.id, sha256(JSON.stringify({ kind: op.kind, payload })),
                JSON.stringify({ reviewId }),
                op.client_wall_at ?? null,
              ],
            );
            await openConflictReview(tx, {
              tenantId,
              writeId: op.idempotency_key,
              hlc,
              reviewId,
              conflictClass: 'REVOKED_DEVICE_WRITE',
              severity: 2,
              entityTable: 'device',
              entityId: device.id,
              proposals: {
                device: { deviceId: device.id, label: device.label, retiredReason: device.retired_reason },
                write: { kind: op.kind, idempotencyKey: op.idempotency_key, payload: payload as JsonValue },
                claimedHlc: op.claimed_hlc ?? null,
                clientWallAt: op.client_wall_at ?? null,
              },
              pendingState: 'safe_default',
              // NOTHING POSTED. A holder of sync.conflict.review decides.
              pendingValue: { posted: false },
              requiredPermission: 'sync.conflict.review',
              locationIds,
            });
            return { key: op.idempotency_key, status: 'quarantined' as const, reviewId };
          }),
        );
      }
      return { acks };
    },

    async drainAbandoned(proof, undrainedCount) {
      const { tenantId, device } = await resolveProvenDevice(proof);
      if (device.status !== 'retired') {
        throw new IdentityError(409, 'device_not_revoked', 'only a revoked device abandons a drain');
      }
      await opts.runner.withTenant(tenantId, async (tx) => {
        const w = await serverWrite(tx, opts.clock, { tenantId, op: 'sync.drain_abandoned', deviceId: device.id });
        const locs = (
          await tx.query<{ location_id: string }>(
            `select location_id from app.device_location_scope where device_id = $1`,
            [device.id],
          )
        ).rows.map((r) => r.location_id);
        await recordIdentityEvent(tx, opts.clock, {
          tenantId,
          writeId: w,
          eventClass: 'write',
          actorKind: 'device',
          actorDeviceId: device.id,
          action: 'device.drain_abandoned',
          subjectTable: 'device',
          subjectId: device.id,
          after: { undrainedCount, locationIds: locs },
        });
        // Severity 1: writes the business made and will never see. Named
        // device, location and count — §2.7 step 5.
        await openConflictReview(tx, {
          tenantId,
          writeId: w,
          hlc: opts.clock.next(),
          reviewId: deterministicUuid(w, 'drain-abandoned'),
          conflictClass: 'REVOKED_DEVICE_DRAIN_ABANDONED',
          severity: 1,
          entityTable: 'device',
          entityId: device.id,
          proposals: { device: { deviceId: device.id, label: device.label }, undrainedCount },
          pendingState: 'safe_default',
          pendingValue: { posted: false, undrainedCount },
          requiredPermission: 'sync.conflict.review',
          locationIds: locs,
        });
      });
      alert({
        kind: 'drain_abandoned',
        tenantId,
        deviceId: device.id,
        detail: `${undrainedCount} write(s) never reached the server (device "${device.label}")`,
      });
    },
  };
}

export const ENROLMENT_TTL_S = ENROLMENT_CODE_TTL_S;

/** Registry statuses in which nobody signs in, refreshes or enrols. */
export const INVITE_PER_SOURCE_PER_HOUR = 60;
const TENANT_CLOSED: ReadonlySet<string> = new Set(['suspended', 'offboarded', 'abandoned']);
export const TENANT_SUSPENDED_MESSAGE =
  'this business’s account is suspended — nothing on this device is lost; contact support';
