/**
 * tenants.provision — a new tenant, its owner and the onboarding link, in
 * idempotent steps (docs/proposals/onboarding-iam-operator.md §3.3).
 *
 * Provisioning touches three systems — the platform registry, the tenant's
 * own RLS context, and the IdP — so it cannot be one transaction. Each step
 * is idempotent on its own and saves a CHECKPOINT on the registry row
 * (platform.tenant.provisioning_state). Re-running with the same
 * idempotency key resumes after the last completed step:
 *
 *   1. registry   platform.tenant (status 'provisioning') + tenant_database.
 *                 The tenant id is DERIVED from the key, so a retry finds the
 *                 row it made; the same key with different input is refused.
 *   2. template   the starter template, applied as app_user inside the
 *                 tenant's own context (ADR-0006: seed data, ordinary rows).
 *   2b. network   the root of the location tree: one GROUP node named for
 *                 the business, in the timezone the operator entered. The
 *                 owner's role is held there. Outlets are added by the
 *                 tenant afterwards (locations, PR D).
 *   3. identity   the owner's sign-in identity at the IdP (link.ts, D4). A
 *                 new identity gets the IdP's own invitation email — the
 *                 owner sets their password and authenticator THERE (D1 = B).
 *   4. owner      the owner's user row: the template's owner role at the
 *                 root, linked to that identity.
 *   5. invite     the onboarding link, which enrols the FIRST device. Run
 *                 again (a retry, or a lost link) it supersedes the earlier
 *                 link — unless a device has enrolled, when it issues none.
 *
 * Checkpoints hold ids and step names only — never a name, an email or a
 * token. The onboarding token exists only in this call's response.
 */
import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { deterministicUuid, type HlcClock } from '@erp/db';
import { provisionPrincipal } from '@erp/db/seed';
import type { AdminRunner, Queryable, TenantRunner } from '../db.js';
import { recordIdentityEvent, serverWrite } from '../identity/audit.js';
import { IDP_LINK_FAILED_MESSAGE, IdpLinkFailed, linkOrCreateIdentity } from '../identity/idp/link.js';
import type { IdpAdminClient } from '../identity/idp/types.js';
import { InviteRefused, issueOwnerInvite } from '../identity/invite.js';
import type { JsonValue } from '../pipeline.js';
import { createLocation } from '../locations.js';
import { inTenantRegistry, loadRegistryRow, recordOperatorAct, type OperatorActor } from './registry.js';
import { templateById, templateServes } from './templates.js';

export interface ProvisionInput {
  readonly idempotencyKey: string;
  readonly legalName: string;
  readonly slug: string;
  readonly jurisdictionCode: string;
  readonly templateId: string;
  /** IANA zone for the root node. Tenant configuration — a jurisdiction can span zones. */
  readonly timezone: string;
  readonly owner: {
    readonly displayName: string;
    readonly email: string;
    readonly phone?: string | undefined;
  };
  readonly firstDevice: {
    readonly label: string;
    readonly formFactor: 'tablet' | 'phone' | 'laptop';
    /**
     * `head_office`: the device is homed at the root — a laptop syncs nothing
     * there (02 §2.5). `first_outlet`: the saga also creates the business's
     * first branch under the root and homes the device at it, so the owner's
     * first tablet can trade.
     */
    readonly location: 'head_office' | 'first_outlet';
    /** Required for `first_outlet`. */
    readonly firstOutletName?: string | undefined;
    /** Printed on receipts; editable later. Defaults to MAIN. */
    readonly firstOutletCode?: string | undefined;
  };
}

export interface ProvisionDeps {
  readonly admin: AdminRunner;
  readonly runner: TenantRunner;
  readonly clock: HlcClock;
  readonly idp?: IdpAdminClient | undefined;
  /** Where the PWA lives: the onboarding link is `${publicWebUrl}/onboard?token=…`. */
  readonly publicWebUrl: string;
  readonly idpLog?: ((e: { op: 'link'; tenantId: string; userId: string | null; outcome: string }) => void) | undefined;
}

export interface ProvisionResult {
  readonly tenantId: string;
  /** Null once the first device has enrolled: there is nothing left to onboard. */
  readonly onboardingLink: string | null;
  readonly expiresAt: string | null;
  /** Steps this call completed (the rest were already done). */
  readonly completed: readonly string[];
}

const STEPS = ['registry', 'template', 'network', 'identity', 'owner', 'invite'] as const;
type Step = (typeof STEPS)[number];

interface Checkpoints {
  inputHash?: string;
  steps?: Partial<Record<Step, Record<string, JsonValue>>>;
}

/** A stable fingerprint of what was asked for, so a reused key with new input is refused. */
function inputHash(input: ProvisionInput): string {
  const canonical = JSON.stringify([
    input.legalName.trim(),
    input.slug,
    input.jurisdictionCode,
    input.templateId,
    input.timezone,
    input.owner.displayName.trim(),
    input.owner.email.trim().toLowerCase(),
    input.owner.phone ?? null,
    input.firstDevice.label.trim(),
    input.firstDevice.formFactor,
    input.firstDevice.location,
  ]);
  return createHash('sha256').update(canonical).digest('base64url');
}

/** The tenant-side username: the mailbox's local part, made safe. Tenant data, editable later. */
export function ownerUsername(email: string): string {
  const local = email.split('@')[0] ?? '';
  const cleaned = local.toLowerCase().replace(/[^a-z0-9._-]+/g, '.').replace(/^[._-]+|[._-]+$/g, '').slice(0, 64);
  return cleaned.length >= 2 ? cleaned : 'owner';
}

export function provisionTenantId(idempotencyKey: string): string {
  return deterministicUuid('erp:provision:tenant', idempotencyKey);
}

async function saveCheckpoint(tx: Queryable, tenantId: string, step: Step, detail: Record<string, JsonValue>): Promise<void> {
  await tx.query(
    `update platform.tenant
        set provisioning_state = jsonb_set(
              jsonb_set(provisioning_state, '{steps}', coalesce(provisioning_state -> 'steps', '{}'::jsonb), true),
              array['steps', $2::text], $3::jsonb, true)
      where id = $1`,
    [tenantId, step, JSON.stringify({ ...detail, at: new Date().toISOString() })],
  );
}

export async function provisionTenant(
  deps: ProvisionDeps,
  actor: OperatorActor,
  input: ProvisionInput,
): Promise<ProvisionResult> {
  const template = templateById(input.templateId);
  if (!template) throw new TRPCError({ code: 'BAD_REQUEST', message: 'unknown template' });
  // A template's tax codes and chart are written against ONE jurisdiction
  // pack. Matching the two is a comparison of data, not a branch on a country.
  if (!templateServes(template, input.jurisdictionCode)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'that template is written for a different jurisdiction' });
  }
  if (!deps.idp) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'the identity provider is not configured on this server (IDP_PROVIDER) — an owner cannot be given a sign-in',
    });
  }
  const idp = deps.idp;
  const tenantId = provisionTenantId(input.idempotencyKey);
  const hash = inputHash(input);
  const completed: Step[] = [];
  const email = input.owner.email.trim().toLowerCase();

  // ---- 1. registry ---------------------------------------------------------
  const state = await inTenantRegistry(deps.admin, tenantId, async (tx) => {
    const existing = await loadRegistryRow(tx, tenantId);
    if (existing) {
      const cp = existing.provisioning_state as Checkpoints;
      if (cp.inputHash !== hash) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'this idempotency key was already used to provision a different tenant',
        });
      }
      return cp;
    }
    const jur = await tx.query(`select 1 from platform.jurisdiction where code = $1`, [input.jurisdictionCode]);
    if (jur.rows.length === 0) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `jurisdiction ${input.jurisdictionCode} is not provisioned` });
    }
    const cp: Checkpoints = { inputHash: hash, steps: {} };
    // G-1: born 'provisioning'; activation is its own act behind the tax gate.
    // A taken slug is refused by its unique index, which RLS does not hide —
    // so the operator learns "taken" without being able to list other rows.
    try {
      await tx.query(
        `insert into platform.tenant
           (id, slug, legal_name, status, jurisdiction_code, template_id, provision_key, provisioning_state)
         values ($1, $2, $3, 'provisioning', $4, $5, $6, $7::jsonb)`,
        [tenantId, input.slug, input.legalName.trim(), input.jurisdictionCode, template.id, input.idempotencyKey, JSON.stringify(cp)],
      );
    } catch (err) {
      if (/tenant_slug_key/.test(err instanceof Error ? err.message : String(err))) {
        throw new TRPCError({ code: 'CONFLICT', message: 'that slug is already taken — choose another' });
      }
      throw err;
    }
    await tx.query(
      `insert into platform.tenant_database (tenant_id, dsn_ref, sync_service_ref)
       values ($1, $2, $3) on conflict (tenant_id) do nothing`,
      [tenantId, 'secret://clusters/eu-west-1-shared/dsn', 'https://sync.invalid/eu-west-1-shared'],
    );
    await saveCheckpoint(tx, tenantId, 'registry', { templateId: template.id });
    completed.push('registry');
    return { ...cp, steps: { registry: {} } } as Checkpoints;
  });
  const done = (step: Step): boolean => state.steps?.[step] !== undefined;
  const checkpoint = (step: Step, detail: Record<string, JsonValue>): Promise<void> =>
    inTenantRegistry(deps.admin, tenantId, (tx) => saveCheckpoint(tx, tenantId, step, detail)).then(() => {
      completed.push(step);
    });

  const audit = (outcome: string, extra: Record<string, JsonValue> = {}): Promise<void> =>
    inTenantRegistry(deps.admin, tenantId, (tx) =>
      recordOperatorAct(tx, actor, 'tenant.provision', tenantId, {
        outcome,
        templateId: template.id,
        completed: [...completed],
        ...extra,
      }),
    );

  try {
    // ---- 2. template -------------------------------------------------------
    if (!done('template')) {
      const applied = await deps.runner.withTenant(tenantId, async (tx) => {
        const result = await template.apply(tx, tenantId);
        return { version: result.templateVersion };
      });
      // No receipt counters here: there is no selling location yet. Each one
      // gets its counter from the template's app.sequence_default row when it
      // is created (../locations.ts).
      await checkpoint('template', { templateId: template.id, version: applied.version });
    }

    // ---- 2b. network -------------------------------------------------------
    if (!done('network')) {
      const network = await deps.runner.withTenant(tenantId, async (tx) => {
        const rootId = await createRootLocation(tx, deps.clock, { tenantId, name: input.legalName.trim(), timezone: input.timezone });
        if (input.firstDevice.location !== 'first_outlet') return { rootLocationId: rootId, firstOutletId: null };
        const outletId = firstOutletId(tenantId);
        const exists = await tx.query(`select 1 from app.location where id = $1`, [outletId]);
        if (exists.rows.length === 0) {
          const writeId = await serverWrite(tx, deps.clock, { tenantId, op: 'onboarding.first_outlet' });
          await createLocation(tx, deps.clock, {
            tenantId,
            id: outletId,
            writeId,
            code: (input.firstDevice.firstOutletCode ?? 'MAIN').trim().toUpperCase(),
            name: (input.firstDevice.firstOutletName ?? '').trim(),
            kind: 'OUTLET',
            parentId: rootId,
            locationTypeId: null,
          });
        }
        return { rootLocationId: rootId, firstOutletId: outletId };
      });
      await checkpoint('network', network);
    }
    const deviceLocationId = input.firstDevice.location === 'first_outlet' ? firstOutletId(tenantId) : null;

    // ---- 3. identity -------------------------------------------------------
    let subject = (state.steps?.identity?.['subject'] as string | undefined) ?? null;
    if (!done('identity') || subject === null) {
      try {
        const linked = await linkOrCreateIdentity(idp, {
          tenantId,
          username: ownerUsername(email),
          displayName: input.owner.displayName.trim(),
          email,
          phone: input.owner.phone ?? null,
        });
        subject = linked.subject;
        deps.idpLog?.({ op: 'link', tenantId, userId: null, outcome: linked.outcome });
      } catch (err) {
        if (err instanceof IdpLinkFailed) {
          deps.idpLog?.({ op: 'link', tenantId, userId: null, outcome: `failed:${err.cause_}` });
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: IDP_LINK_FAILED_MESSAGE });
        }
        throw err;
      }
      // The subject is the IdP's opaque id — not personal data in itself.
      await checkpoint('identity', { subject, issuer: idp.issuer });
    }

    // ---- 4. owner ----------------------------------------------------------
    const ownerId = deterministicUuid('erp:provision:owner', tenantId);
    if (!done('owner')) {
      await deps.runner.withTenant(tenantId, async (tx) => {
        const exists = await tx.query(`select 1 from app.user_account where id = $1`, [ownerId]);
        const username = ownerUsername(email);
        // The template's owner role at the root (provisionPrincipal's default).
        await provisionPrincipal(tx, tenantId, { userId: ownerId, username, displayName: input.owner.displayName.trim() });
        await tx.query(
          `update app.user_account
              set subject_issuer = $2, subject_ref = $3, email = $4, phone = $5, updated_at = transaction_timestamp()
            where id = $1`,
          [ownerId, idp.issuer, subject, email, input.owner.phone ?? null],
        );
        if (exists.rows.length === 0) {
          const w = await serverWrite(tx, deps.clock, { tenantId, op: 'onboarding.owner', userId: ownerId });
          await recordIdentityEvent(tx, deps.clock, {
            tenantId,
            writeId: w,
            eventClass: 'write',
            actorKind: 'system',
            action: 'user.create',
            subjectTable: 'user_account',
            subjectId: ownerId,
            after: { username, displayName: input.owner.displayName.trim(), linked: true, owner: true, provisioned: true },
          });
        }
      });
      await checkpoint('owner', { userId: ownerId });
    }

    // ---- 5. invite ---------------------------------------------------------
    const issued = await deps.runner.withTenant(tenantId, async (tx) => {
      const devices = await tx.query<{ n: string }>(`select count(*)::text as n from app.device`);
      if (Number(devices.rows[0]?.n ?? '0') > 0) return null;
      return issueOwnerInvite(tx, deps.clock, {
        tenantId,
        userId: ownerId,
        device: { label: input.firstDevice.label.trim(), formFactor: input.firstDevice.formFactor, locationId: deviceLocationId },
        issuedBy: { kind: 'operator', ref: `${actor.issuer}|${actor.subject}` },
      });
    });
    await checkpoint('invite', issued ? { inviteId: issued.inviteId } : { skipped: 'device_enrolled' });
    await audit('ok', { inviteId: issued?.inviteId ?? null });
    return {
      tenantId,
      onboardingLink: issued ? onboardingLink(deps.publicWebUrl, issued.token) : null,
      expiresAt: issued?.expiresAt ? new Date(issued.expiresAt).toISOString() : null,
      completed,
    };
  } catch (err) {
    // The failure is recorded; the checkpoints say where a retry resumes.
    await audit('failed', { error: err instanceof TRPCError ? err.code : 'internal' }).catch(() => undefined);
    if (err instanceof InviteRefused) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: err.message });
    throw err;
  }
}

/**
 * The root of a new tenant's location tree. Idempotent: the id is derived
 * from the tenant, and an existing root (of any id) is left alone.
 */
export async function createRootLocation(
  tx: Queryable,
  clock: HlcClock,
  input: { tenantId: string; name: string; timezone: string },
): Promise<string> {
  const existing = await tx.query<{ id: string }>(
    `select id from app.location where parent_id is null and deleted_at is null order by code limit 1`,
  );
  if (existing.rows[0]) return existing.rows[0].id;
  const id = deterministicUuid('erp:provision:root-location', input.tenantId);
  const writeId = await serverWrite(tx, clock, { tenantId: input.tenantId, op: 'onboarding.root_location' });
  await tx.query(
    `insert into app.location (tenant_id, id, write_id, hlc, code, name, kind, location_type_id, parent_id, is_active, timezone)
     values ($1, $2, $3, $4, 'ROOT', $5, 'GROUP', null, null, true, $6)`,
    [input.tenantId, id, writeId, clock.next(), input.name, input.timezone],
  );
  return id;
}

/** The first branch `first_outlet` creates: derived, so a resumed saga finds it. */
export function firstOutletId(tenantId: string): string {
  return deterministicUuid('erp:provision:first-outlet', tenantId);
}

export function onboardingLink(publicWebUrl: string, token: string): string {
  const base = publicWebUrl.endsWith('/') ? publicWebUrl.slice(0, -1) : publicWebUrl;
  return `${base}/onboard?token=${token}`;
}
