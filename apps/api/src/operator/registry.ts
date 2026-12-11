/**
 * The operator plane's access to the tenant registry (0036).
 *
 * erp_operator is NOBYPASSRLS (infra/supabase/roles.sql refuses to run
 * otherwise) and platform.tenant has forced RLS keyed on the tenant GUC. So an
 * operator statement acts on ONE tenant's registry row at a time, with that
 * tenant's id in the GUC — the canonical predicate admits exactly that row,
 * for reads and writes. Listing goes through platform.tenant_ops_summary(),
 * which returns counts only. In the hermetic tests the AdminRunner is the
 * superuser and the GUC changes nothing; the erp_operator suite runs the same
 * code as a real NOBYPASSRLS role to prove it works where it matters.
 *
 * The lifecycle acts live here too, so the dev-path provisioning router and
 * the operator router share one implementation of each gate.
 */
import { TRPCError } from '@trpc/server';
import { uuidv7 } from '@erp/db';
import type { AdminRunner, Queryable } from '../db.js';
import type { JsonValue } from '../pipeline.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Run `fn` in one operator transaction scoped to ONE tenant's registry row. */
export function inTenantRegistry<T>(admin: AdminRunner, tenantId: string, fn: (tx: Queryable) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(tenantId)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'tenantId must be a uuid' });
  return admin.run(async (tx) => {
    await tx.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    return fn(tx);
  });
}

export interface OperatorActor {
  readonly issuer: string;
  readonly subject: string;
}

/** Append one operator act. Ids, step names and outcomes only. */
export async function recordOperatorAct(
  tx: Queryable,
  actor: OperatorActor,
  action: string,
  tenantId: string | null,
  detail: Record<string, JsonValue> = {},
  /** The lead the act is about (0039), when there is one. */
  leadId: string | null = null,
): Promise<void> {
  await tx.query(
    `insert into platform.operator_audit (id, operator_issuer, operator_subject, action, subject_tenant_id, subject_lead_id, detail)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [uuidv7(), actor.issuer, actor.subject, action, tenantId, leadId, JSON.stringify(detail)],
  );
}

export interface RegistryRow {
  id: string;
  slug: string;
  legal_name: string;
  status: string;
  jurisdiction_code: string;
  template_id: string | null;
  activated_at: string | null;
  suspended_at: string | null;
  suspend_reason: string | null;
  provisioning_state: Record<string, unknown>;
  provision_key: string | null;
}

/** The registry row, under the tenant's GUC (see inTenantRegistry). */
export async function loadRegistryRow(tx: Queryable, tenantId: string): Promise<RegistryRow | undefined> {
  const r = await tx.query<RegistryRow>(
    `select id, slug, legal_name, status, jurisdiction_code, template_id,
            activated_at::text, suspended_at::text, suspend_reason, provisioning_state, provision_key::text
       from platform.tenant where id = $1`,
    [tenantId],
  );
  return r.rows[0];
}

export interface ActivationReadiness {
  ratesInForce: number;
  unconfirmedTaxCodes: string[];
  canActivate: boolean;
}

/** Rates in force for a jurisdiction, and which carry no practitioner's confirmation (§2.8). */
export async function activationReadiness(tx: Queryable, jurisdictionCode: string): Promise<ActivationReadiness> {
  const rates = await tx.query<{ tax_code: string; confirmed_by: string | null }>(
    `select tax_code, confirmed_by from platform.tax_rate
      where jurisdiction_code = $1 and upper_inf(effective) order by tax_code`,
    [jurisdictionCode],
  );
  const unconfirmed = rates.rows.filter((r) => r.confirmed_by === null).map((r) => r.tax_code);
  return { ratesInForce: rates.rows.length, unconfirmedTaxCodes: unconfirmed, canActivate: unconfirmed.length === 0 };
}

/**
 * provisioning → active, behind the §2.8 tax gate (G-1). Must run under the
 * tenant's GUC. Idempotent on an already-active tenant. A SUSPENDED tenant is
 * not activated here — that is reactivate's job.
 */
export async function activateTenantTx(
  tx: Queryable,
  tenantId: string,
): Promise<{ tenantId: string; status: 'active'; alreadyActive: boolean }> {
  const tenant = await loadRegistryRow(tx, tenantId);
  if (!tenant) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such tenant' });
  if (tenant.status === 'active') return { tenantId, status: 'active', alreadyActive: true };
  if (tenant.status !== 'provisioning') {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `a ${tenant.status} tenant cannot be activated` });
  }
  const readiness = await activationReadiness(tx, tenant.jurisdiction_code);
  if (!readiness.canActivate) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        `TAX_RATES_UNCONFIRMED: ${readiness.unconfirmedTaxCodes.length} tax rate(s) in force for ` +
        `${tenant.jurisdiction_code} carry no confirmation from a qualified practitioner ` +
        `(${readiness.unconfirmedTaxCodes.join(', ')}). CLAUDE.md §2.8 makes that ` +
        `review blocking: a tenant may not trade under rates nobody has attested to.`,
    });
  }
  await tx.query(
    `update platform.tenant set status = 'active', activated_at = transaction_timestamp() where id = $1`,
    [tenantId],
  );
  return { tenantId, status: 'active', alreadyActive: false };
}

/** active | provisioning → suspended. Nobody signs in, refreshes or enrols until reactivated. */
export async function suspendTenantTx(tx: Queryable, tenantId: string, reason: string): Promise<{ previous: string }> {
  const tenant = await loadRegistryRow(tx, tenantId);
  if (!tenant) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such tenant' });
  if (tenant.status === 'suspended') return { previous: 'suspended' };
  if (tenant.status !== 'active' && tenant.status !== 'provisioning') {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `a ${tenant.status} tenant cannot be suspended` });
  }
  await tx.query(
    `update platform.tenant
        set status = 'suspended', suspended_at = transaction_timestamp(), suspend_reason = $2
      where id = $1`,
    [tenantId, reason],
  );
  return { previous: tenant.status };
}

/** suspended → active (if it had been activated) or back to provisioning. */
export async function reactivateTenantTx(tx: Queryable, tenantId: string): Promise<{ status: string }> {
  const tenant = await loadRegistryRow(tx, tenantId);
  if (!tenant) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such tenant' });
  if (tenant.status !== 'suspended') return { status: tenant.status };
  const status = tenant.activated_at !== null ? 'active' : 'provisioning';
  await tx.query(
    `update platform.tenant set status = $2, suspended_at = null, suspend_reason = null where id = $1`,
    [tenantId, status],
  );
  return { status };
}
