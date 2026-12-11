/**
 * /operator/trpc — the operator console's API (docs/proposals/onboarding-iam-operator.md §3.3).
 *
 * WHAT AN OPERATOR CAN SEE: the tenant registry, counts and timestamps from
 * platform.tenant_ops_summary(), the jurisdiction pack's unconfirmed rates,
 * the owner-invite state, and the operator audit trail. NOT a tenant's
 * business data — no sales, stock, customers or people beyond counts
 * (02-security §2.8 governs that, and it is not built here).
 *
 * WHAT AN OPERATOR CANNOT DO: confirm a tax rate (that is the qualified
 * practitioner's act, CLAUDE.md §2.8), act as a tenant user, or reach any
 * tenant procedure — the token's audience is erp-operator, which every tenant
 * route refuses.
 *
 * Every act writes platform.operator_audit.
 */
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { zLocationCode } from '@erp/contracts';
import { InviteRefused, issueOwnerInvite } from '../identity/invite.js';
import { zUuid } from '../wire.js';
import {
  LEAD_STATUSES,
  SETTABLE_LEAD_STATUSES,
  assertLeadConvertible,
  getLead,
  leadWizardDefaults,
  listLeads,
  markLeadConverted,
  setLeadStatus,
} from './leads.js';
import { onboardingLink, provisionTenant, provisionTenantId } from './provision.js';
import {
  activateTenantTx,
  activationReadiness,
  inTenantRegistry,
  loadRegistryRow,
  reactivateTenantTx,
  recordOperatorAct,
  suspendTenantTx,
} from './registry.js';
import { TEMPLATE_IDS, listTemplates } from './templates.js';
import { opProcedure, opRouter } from './trpc.js';

const IANA_ZONES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('timeZone'));

const TENANT_STATUSES = ['provisioning', 'active', 'suspended', 'migrating', 'offboarding', 'offboarded', 'abandoned'] as const;

const provisionInput = z
  .object({
    /** Client-generated. A retry with the same key RESUMES; a new key is a new tenant. */
    idempotencyKey: zUuid,
    legalName: z.string().trim().min(1).max(200),
    slug: z
      .string()
      .min(2)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and hyphens'),
    jurisdictionCode: z.string().length(2),
    templateId: z.enum(TEMPLATE_IDS),
    timezone: z
      .string()
      .min(1)
      .max(64)
      .refine((tz) => IANA_ZONES.has(tz), 'not an IANA time zone'),
    owner: z
      .object({
        displayName: z.string().trim().min(1).max(120),
        email: z.string().trim().toLowerCase().email().max(254),
        phone: z.string().trim().min(5).max(32).optional(),
      })
      .strict(),
    firstDevice: z
      .object({
        label: z.string().trim().min(1).max(80),
        formFactor: z.enum(['tablet', 'phone', 'laptop']),
        location: z.enum(['head_office', 'first_outlet']),
        firstOutletName: z.string().trim().min(1).max(80).optional(),
        firstOutletCode: zLocationCode.optional(),
      })
      .strict()
      .refine((d) => d.location !== 'first_outlet' || d.firstOutletName !== undefined, {
        message: 'name the first branch',
        path: ['firstOutletName'],
      }),
    /** The demo request this business came from (PR F). Marked converted once provisioning succeeds. */
    leadId: zUuid.optional(),
  })
  .strict();

interface SummaryRow {
  tenant_id: string;
  slug: string;
  legal_name: string;
  status: string;
  jurisdiction_code: string;
  template_id: string | null;
  created_at: string;
  activated_at: string | null;
  suspended_at: string | null;
  devices_ever: number;
  devices_active: number;
  users_active: number;
  locations: number;
  last_seen_at: string | null;
  owner_invite_state: string;
}

const SUMMARY_COLUMNS = `tenant_id, slug, legal_name, status, jurisdiction_code, template_id,
  created_at::text, activated_at::text, suspended_at::text, devices_ever, devices_active,
  users_active, locations, last_seen_at::text, owner_invite_state`;

function summaryOut(r: SummaryRow, unconfirmed: number) {
  return {
    tenantId: r.tenant_id,
    slug: r.slug,
    legalName: r.legal_name,
    status: r.status,
    jurisdictionCode: r.jurisdiction_code,
    templateId: r.template_id,
    createdAt: r.created_at,
    activatedAt: r.activated_at,
    suspendedAt: r.suspended_at,
    devicesEver: r.devices_ever,
    devicesActive: r.devices_active,
    usersActive: r.users_active,
    locations: r.locations,
    lastSeenAt: r.last_seen_at,
    ownerInviteState: r.owner_invite_state,
    canActivate: r.status === 'provisioning' && unconfirmed === 0,
  };
}

function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export const operatorRouter = opRouter({
  whoami: opProcedure.query(({ ctx }) => ({ issuer: ctx.operator.issuer, subject: ctx.operator.subject })),

  catalog: opRouter({
    jurisdictions: opProcedure.query(({ ctx }) =>
      ctx.deps.admin.run(async (tx) => {
        const r = await tx.query<{ code: string; name: string; currency_code: string }>(
          `select code, name, currency_code from platform.jurisdiction order by code`,
        );
        return r.rows.map((j) => ({ code: j.code, name: j.name, currencyCode: j.currency_code }));
      }),
    ),
    templates: opProcedure.query(() => listTemplates()),
  }),

  tenants: opRouter({
    list: opProcedure
      .input(
        z
          .object({
            status: z.enum(TENANT_STATUSES).optional(),
            q: z.string().trim().min(1).max(80).optional(),
          })
          .strict()
          .optional(),
      )
      .query(({ ctx, input }) =>
        ctx.deps.admin.run(async (tx) => {
          const rows = await tx.query<SummaryRow>(
            `select ${SUMMARY_COLUMNS}
               from platform.tenant_ops_summary()
              where ($1::text is null or status = $1)
                and ($2::text is null or slug ilike '%' || $2 || '%' escape '\\'
                                      or legal_name ilike '%' || $2 || '%' escape '\\')
              order by created_at desc
              limit 500`,
            [input?.status ?? null, input?.q ? escapeLike(input.q) : null],
          );
          const gates = await tx.query<{ jurisdiction_code: string; unconfirmed: number }>(
            `select jurisdiction_code, count(*) filter (where confirmed_by is null)::int as unconfirmed
               from platform.tax_rate where upper_inf(effective) group by jurisdiction_code`,
          );
          const unconfirmed = new Map(gates.rows.map((g) => [g.jurisdiction_code, g.unconfirmed]));
          return rows.rows.map((r) => summaryOut(r, unconfirmed.get(r.jurisdiction_code) ?? 0));
        }),
      ),

    get: opProcedure.input(z.object({ tenantId: zUuid }).strict()).query(({ ctx, input }) =>
      inTenantRegistry(ctx.deps.admin, input.tenantId, async (tx) => {
        const reg = await loadRegistryRow(tx, input.tenantId);
        if (!reg) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such tenant' });
        const summary = await tx.query<SummaryRow>(
          `select ${SUMMARY_COLUMNS} from platform.tenant_ops_summary() where tenant_id = $1`,
          [input.tenantId],
        );
        const readiness = await activationReadiness(tx, reg.jurisdiction_code);
        const audit = await tx.query<{ at: string; action: string; operator_subject: string; detail: unknown }>(
          `select at::text, action, operator_subject, detail from platform.operator_audit
            where subject_tenant_id = $1 order by at desc limit 20`,
          [input.tenantId],
        );
        const steps = (reg.provisioning_state as { steps?: Record<string, { at?: string }> }).steps ?? {};
        return {
          ...summaryOut(summary.rows[0]!, readiness.unconfirmedTaxCodes.length),
          suspendReason: reg.suspend_reason,
          readiness,
          provisioningSteps: Object.entries(steps).map(([step, v]) => ({ step, at: v.at ?? null })),
          audit: audit.rows.map((a) => ({ at: a.at, action: a.action, operator: a.operator_subject, detail: a.detail })),
        };
      }),
    ),

    provision: opProcedure.input(provisionInput).mutation(async ({ ctx, input }) => {
      const { leadId, ...rest } = input;
      if (leadId) await assertLeadConvertible(ctx.deps.admin, leadId, provisionTenantId(input.idempotencyKey));
      const result = await provisionTenant(ctx.deps, ctx.operator, rest);
      if (leadId) await markLeadConverted(ctx.deps.admin, ctx.operator, leadId, result.tenantId);
      return result;
    }),

    /** provisioning → active, behind the §2.8 tax gate. Rates are never confirmed from here. */
    activate: opProcedure.input(z.object({ tenantId: zUuid }).strict()).mutation(async ({ ctx, input }) => {
      try {
        return await inTenantRegistry(ctx.deps.admin, input.tenantId, async (tx) => {
          const out = await activateTenantTx(tx, input.tenantId);
          await recordOperatorAct(tx, ctx.operator, 'tenant.activate', input.tenantId, { alreadyActive: out.alreadyActive });
          return out;
        });
      } catch (err) {
        // A refusal is an act worth recording too (in its own unit of work).
        if (err instanceof TRPCError && err.code === 'PRECONDITION_FAILED') {
          await inTenantRegistry(ctx.deps.admin, input.tenantId, (tx) =>
            recordOperatorAct(tx, ctx.operator, 'tenant.activate_refused', input.tenantId, { reason: err.message.split(':')[0] ?? 'refused' }),
          ).catch(() => undefined);
        }
        throw err;
      }
    }),

    suspend: opProcedure
      .input(z.object({ tenantId: zUuid, reason: z.string().trim().min(3).max(500) }).strict())
      .mutation(({ ctx, input }) =>
        inTenantRegistry(ctx.deps.admin, input.tenantId, async (tx) => {
          const out = await suspendTenantTx(tx, input.tenantId, input.reason);
          await recordOperatorAct(tx, ctx.operator, 'tenant.suspend', input.tenantId, { previous: out.previous });
          return { tenantId: input.tenantId, status: 'suspended' as const };
        }),
      ),

    reactivate: opProcedure.input(z.object({ tenantId: zUuid }).strict()).mutation(({ ctx, input }) =>
      inTenantRegistry(ctx.deps.admin, input.tenantId, async (tx) => {
        const out = await reactivateTenantTx(tx, input.tenantId);
        await recordOperatorAct(tx, ctx.operator, 'tenant.reactivate', input.tenantId, { status: out.status });
        return { tenantId: input.tenantId, status: out.status };
      }),
    ),

    /** A fresh onboarding link, superseding the last. Refused once any device has enrolled. */
    reissueOnboardingLink: opProcedure.input(z.object({ tenantId: zUuid }).strict()).mutation(async ({ ctx, input }) => {
      const reg = await inTenantRegistry(ctx.deps.admin, input.tenantId, (tx) => loadRegistryRow(tx, input.tenantId));
      if (!reg) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such tenant' });
      if (reg.status !== 'provisioning' && reg.status !== 'active') {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `a ${reg.status} tenant cannot be onboarded` });
      }
      const issued = await ctx.deps.runner.withTenant(input.tenantId, async (tx) => {
        const devices = await tx.query<{ n: string }>(`select count(*)::text as n from app.device`);
        if (Number(devices.rows[0]?.n ?? '0') > 0) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'this business already has an enrolled device — further devices are added from its Devices screen',
          });
        }
        const last = await tx.query<{
          user_id: string;
          device_label: string;
          device_form_factor: 'tablet' | 'phone' | 'laptop';
          device_location_id: string | null;
        }>(
          `select user_id, device_label, device_form_factor, device_location_id
             from app.account_invite where purpose = 'tenant_owner'
            order by created_at desc limit 1`,
        );
        const prior = last.rows[0];
        if (!prior) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'this tenant has no owner yet — finish provisioning first' });
        }
        try {
          return await issueOwnerInvite(tx, ctx.deps.clock, {
            tenantId: input.tenantId,
            userId: prior.user_id,
            device: { label: prior.device_label, formFactor: prior.device_form_factor, locationId: prior.device_location_id },
            issuedBy: { kind: 'operator', ref: `${ctx.operator.issuer}|${ctx.operator.subject}` },
          });
        } catch (err) {
          if (err instanceof InviteRefused) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: err.message });
          throw err;
        }
      });
      await inTenantRegistry(ctx.deps.admin, input.tenantId, (tx) =>
        recordOperatorAct(tx, ctx.operator, 'tenant.reissue_onboarding_link', input.tenantId, { inviteId: issued.inviteId }),
      );
      return {
        tenantId: input.tenantId,
        onboardingLink: onboardingLink(ctx.deps.publicWebUrl, issued.token),
        expiresAt: new Date(issued.expiresAt).toISOString(),
      };
    }),
  }),

  /** Demo requests from the marketing site (PR F). Platform data; no tenant owns a lead. */
  leads: opRouter({
    list: opProcedure
      .input(
        z
          .object({
            status: z.enum(LEAD_STATUSES).optional(),
            q: z.string().trim().max(100).optional(),
            before: z.string().datetime({ offset: true }).optional(),
          })
          .strict()
          .default({}),
      )
      .query(({ ctx, input }) => listLeads(ctx.deps.admin, input)),
    get: opProcedure.input(z.object({ leadId: zUuid }).strict()).query(({ ctx, input }) => getLead(ctx.deps.admin, input.leadId)),
    setStatus: opProcedure
      .input(z.object({ leadId: zUuid, status: z.enum(SETTABLE_LEAD_STATUSES) }).strict())
      .mutation(({ ctx, input }) => setLeadStatus(ctx.deps.admin, ctx.operator, input)),
    /** Prefills for the New business form. Writes nothing; provision({ leadId }) converts. */
    convert: opProcedure
      .input(z.object({ leadId: zUuid }).strict())
      .query(({ ctx, input }) => leadWizardDefaults(ctx.deps.admin, input.leadId)),
  }),
});

export type OperatorRouter = typeof operatorRouter;
