/**
 * Leads — demo requests from the marketing site (migration 0039, PR F).
 *
 * Platform data: no tenant owns a lead, so these run as the operator role with
 * no tenant in the GUC. app_user holds no privilege on platform.demo_request,
 * so no tenant request can reach one; erp_operator may read them and move only
 * their status columns.
 *
 * A lead becomes `converted` in exactly one way: `tenants.provision({ leadId })`
 * succeeding. `setStatus` covers the rest of the funnel and never converts.
 */
import { TRPCError } from '@trpc/server';
import type { AdminRunner, Queryable } from '../db.js';
import { recordOperatorAct, type OperatorActor } from './registry.js';

export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'converted', 'rejected'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
/** What an operator may set by hand. `converted` is reached only by provisioning. */
export const SETTABLE_LEAD_STATUSES = ['new', 'contacted', 'qualified', 'rejected'] as const;

interface LeadRow {
  id: string;
  created_at: string;
  name: string;
  company: string;
  email: string;
  phone: string | null;
  country_code: string;
  outlets_band: string;
  message: string | null;
  source: string;
  status: LeadStatus;
  status_changed_at: string | null;
  converted_tenant_id: string | null;
}

const COLUMNS = `id, created_at::text, name, company, email, phone, country_code, outlets_band, message,
  source, status, status_changed_at::text, converted_tenant_id`;

function out(r: LeadRow) {
  return {
    leadId: r.id,
    createdAt: r.created_at,
    name: r.name,
    company: r.company,
    email: r.email,
    phone: r.phone,
    countryCode: r.country_code,
    outletsBand: r.outlets_band,
    message: r.message,
    source: r.source,
    status: r.status,
    statusChangedAt: r.status_changed_at,
    convertedTenantId: r.converted_tenant_id,
  };
}
export type Lead = ReturnType<typeof out>;

function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const PAGE = 50;

export async function listLeads(
  admin: AdminRunner,
  input: { status?: LeadStatus | undefined; q?: string | undefined; before?: string | undefined },
): Promise<{ rows: Lead[]; counts: Record<LeadStatus, number>; nextBefore: string | null }> {
  return admin.run(async (tx) => {
    const where: string[] = [];
    const args: unknown[] = [];
    if (input.status) {
      args.push(input.status);
      where.push(`status = $${args.length}`);
    }
    if (input.q) {
      args.push(`%${escapeLike(input.q.trim().toLowerCase())}%`);
      where.push(`(lower(company) like $${args.length} or lower(name) like $${args.length} or email like $${args.length})`);
    }
    if (input.before) {
      args.push(input.before);
      where.push(`created_at < $${args.length}::timestamptz`);
    }
    const r = await tx.query<LeadRow>(
      `select ${COLUMNS} from platform.demo_request
        ${where.length ? `where ${where.join(' and ')}` : ''}
        order by created_at desc, id desc limit ${PAGE + 1}`,
      args,
    );
    const c = await tx.query<{ status: LeadStatus; n: number }>(
      `select status, count(*)::int as n from platform.demo_request group by status`,
    );
    const counts = Object.fromEntries(LEAD_STATUSES.map((s) => [s, 0])) as Record<LeadStatus, number>;
    for (const row of c.rows) counts[row.status] = row.n;
    const rows = r.rows.slice(0, PAGE).map(out);
    return { rows, counts, nextBefore: r.rows.length > PAGE ? (rows.at(-1)?.createdAt ?? null) : null };
  });
}

export async function loadLead(tx: Queryable, leadId: string): Promise<Lead | undefined> {
  const r = await tx.query<LeadRow>(`select ${COLUMNS} from platform.demo_request where id = $1`, [leadId]);
  return r.rows[0] ? out(r.rows[0]) : undefined;
}

export async function getLead(admin: AdminRunner, leadId: string) {
  return admin.run(async (tx) => {
    const lead = await loadLead(tx, leadId);
    if (!lead) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such lead' });
    const audit = await tx.query<{ at: string; action: string; operator_subject: string; detail: Record<string, unknown> }>(
      `select at::text, action, operator_subject, detail from platform.operator_audit
        where subject_lead_id = $1 order by at desc limit 20`,
      [leadId],
    );
    return {
      lead,
      audit: audit.rows.map((a) => ({ at: a.at, action: a.action, operator: a.operator_subject, detail: a.detail })),
    };
  });
}

export async function setLeadStatus(
  admin: AdminRunner,
  actor: OperatorActor,
  input: { leadId: string; status: (typeof SETTABLE_LEAD_STATUSES)[number] },
): Promise<Lead> {
  return admin.run(async (tx) => {
    const lead = await loadLead(tx, input.leadId);
    if (!lead) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such lead' });
    if (lead.status === 'converted') {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'this lead is already a business — its status is final' });
    }
    if (lead.status === input.status) return lead;
    await tx.query(
      `update platform.demo_request set status = $2, status_changed_at = transaction_timestamp() where id = $1`,
      [input.leadId, input.status],
    );
    await recordOperatorAct(tx, actor, 'lead.set_status', null, { from: lead.status, to: input.status }, input.leadId);
    return { ...lead, status: input.status };
  });
}

/**
 * Wizard defaults for a lead. Prefills only — nothing is written, and the
 * operator edits every field before provisioning. The jurisdiction is offered
 * only when a pack with the lead's country code is provisioned: a comparison
 * of data, never a branch on a country.
 */
export async function leadWizardDefaults(admin: AdminRunner, leadId: string) {
  return admin.run(async (tx) => {
    const lead = await loadLead(tx, leadId);
    if (!lead) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such lead' });
    if (lead.status === 'converted') {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'this lead is already a business' });
    }
    const jur = await tx.query(`select 1 from platform.jurisdiction where code = $1`, [lead.countryCode]);
    return {
      leadId: lead.leadId,
      legalName: lead.company,
      jurisdictionCode: jur.rows.length > 0 ? lead.countryCode : null,
      owner: { displayName: lead.name, email: lead.email, phone: lead.phone },
    };
  });
}

/** Refuse to provision from a lead that is missing, or already another tenant. */
export async function assertLeadConvertible(admin: AdminRunner, leadId: string, tenantId: string): Promise<void> {
  const lead = await admin.run((tx) => loadLead(tx, leadId));
  if (!lead) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such lead' });
  if (lead.status === 'converted' && lead.convertedTenantId !== tenantId) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'this lead is already a different business' });
  }
}

/** Mark the lead converted to `tenantId`. Idempotent on a resumed provision. */
export async function markLeadConverted(admin: AdminRunner, actor: OperatorActor, leadId: string, tenantId: string): Promise<void> {
  await admin.run(async (tx) => {
    const r = await tx.query(
      `update platform.demo_request
          set status = 'converted', converted_tenant_id = $2, status_changed_at = transaction_timestamp()
        where id = $1 and status <> 'converted'
        returning id`,
      [leadId, tenantId],
    );
    if (r.rows.length > 0) {
      await recordOperatorAct(tx, actor, 'lead.convert', tenantId, {}, leadId);
    }
  });
}
