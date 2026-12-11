/**
 * The "General distribution" starter template (ADR-0006; onboarding proposal
 * §3.4, PR D) — for a business that is NOT a construction-materials network.
 *
 * Same contract as the construction template (./template.ts): SEED DATA,
 * applied once, producing ORDINARY EDITABLE ROWS keyed deterministically in
 * (tenant, template, ref) and inserted ON CONFLICT DO NOTHING, so a re-run
 * changes nothing a tenant has since edited. No code anywhere asks which
 * template a tenant was given (CLAUDE.md §2.9).
 *
 * WHAT IT HOLDS: units of measure, location-type vocabulary, movement reasons,
 * ONE retail price-list structure (no prices), tender methods, four roles, and
 * the receipt-numbering format a location added later is numbered with (0037).
 *
 * WHAT IT DELIBERATELY DOES NOT HOLD:
 *   · a catalogue — a general distributor's products are its own, entered or
 *     imported at onboarding (`products.import`), never 219 cement SKUs;
 *   · suppliers, locations, users, prices, opening balances, money amounts;
 *   · a chart of accounts. None is written for this template yet: a ledger
 *     engineer writes one, and a qualified accountant reviews it before a
 *     tenant on it has its ledger go live (CLAUDE.md §2.8);
 *   · tax CODES or RATES. With no catalogue it references none, which is what
 *     lets it serve ANY jurisdiction pack: the price list's currency is read
 *     from the tenant's own pack row, never assumed.
 */
import { createHlcClock, hlcNodeFromName } from '../hlc.js';
import { deterministicUuid, sha256Hex } from '../ids.js';
import type { Queryable } from '../testing/harness.js';
import { ACCOUNTS, COUNTER_STAFF, OUTLET_MANAGER, type TemplateRole } from './roles.js';
import { TEMPLATE_UOMS } from './skus.js';
import { batchInsert, MOVEMENT_REASONS } from './template.js';
import { TEMPLATE_TENDER_METHODS } from './tenders.js';

export const GENERIC_TEMPLATE_ID = 'general-distribution';
export const GENERIC_TEMPLATE_VERSION = 1;

const hlcClock = createHlcClock(hlcNodeFromName('erp-template-applier'));

function rowId(tenantId: string, ref: string): string {
  return deterministicUuid(tenantId, GENERIC_TEMPLATE_ID, ref);
}

async function moduleWrite(tx: Queryable, tenantId: string, module: string): Promise<string> {
  const writeId = deterministicUuid(tenantId, GENERIC_TEMPLATE_ID, 'write', module);
  await tx.query(
    `insert into app.write_log
       (tenant_id, id, origin, hlc, claimed_hlc, device_id, user_id, location_id,
        op, schema_version, request_hash, response_body)
     values ($1, $2, 'SERVER', $3, null, null, null, null, $4, 1, decode($5, 'hex'), null)
     on conflict (tenant_id, id) do nothing`,
    [
      tenantId,
      writeId,
      hlcClock.next(),
      `template.apply:${module}`,
      sha256Hex(`${GENERIC_TEMPLATE_ID}@${GENERIC_TEMPLATE_VERSION}:${module}`),
    ],
  );
  return writeId;
}

/** Units a general distributor sells in. A tenant adds its own afterwards. */
const GENERIC_UOM_CODES = ['PIECE', 'UNIT', 'PACK', 'BOX', 'BAG', 'SET', 'PAIR', 'KG', 'METRE', 'SQM', 'LITRE'];

const GENERIC_LOCATION_TYPES = [
  { code: 'BRANCH', name: 'Branch' },
  { code: 'STORE', name: 'Store or warehouse' },
];

/**
 * Four roles. The permission sets are the construction template's, because
 * the controls they encode — counter staff cannot override a price or change
 * a credit limit; Accounts records nothing at the counter — are the brief's
 * rules for any distributor (CLAUDE.md §2.6), not construction rules. The
 * names and descriptions are this template's words, and every row is editable.
 */
export const GENERIC_ROLES: readonly TemplateRole[] = [
  {
    ref: 'owner',
    name: 'Owner',
    description: 'Runs the business. Holds every permission by construction; every use is audited.',
    isOwner: true,
    permissions: [],
  },
  {
    ...OUTLET_MANAGER,
    ref: 'branch_manager',
    name: 'Branch manager',
    description: 'Runs a branch: sells, adjusts stock with a reason, sees local reports, sells on credit to a limit.',
  },
  {
    ...COUNTER_STAFF,
    ref: 'sales_staff',
    name: 'Sales staff',
    description: 'Sells at the counter and looks up stock and prices. No price overrides, no credit limit changes.',
  },
  {
    ...ACCOUNTS,
    ref: 'accounts',
    name: 'Accounts',
    description: 'Customer credit, payables and receivables, the books and the payroll register. Records nothing at the counter.',
  },
];

export interface ApplyGenericTemplateResult {
  templateId: string;
  templateVersion: number;
}

/**
 * Apply the generic template for one tenant, INSIDE that tenant's own context
 * (`db.withTenant(tenantId, (tx) => applyGenericTemplate(tx, tenantId))`).
 * Works for any jurisdiction the tenant belongs to.
 */
export async function applyGenericTemplate(tx: Queryable, tenantId: string): Promise<ApplyGenericTemplateResult> {
  const pack = await tx.query<{ currency_code: string; since: string }>(
    `select j.currency_code, t.created_at::date::text as since
       from platform.tenant t
       join platform.jurisdiction j on j.code = t.jurisdiction_code
      where t.id = $1`,
    [tenantId],
  );
  const row = pack.rows[0];
  if (!row) throw new Error(`tenant ${tenantId} has no jurisdiction pack`);

  // --- units_of_measure ----------------------------------------------------
  {
    const writeId = await moduleWrite(tx, tenantId, 'units_of_measure');
    const uoms = TEMPLATE_UOMS.filter((u) => GENERIC_UOM_CODES.includes(u.code));
    await batchInsert(
      tx,
      'app.unit_of_measure',
      ['tenant_id', 'id', 'write_id', 'hlc', 'code', 'name', 'dimension', 'qty_scale', 'origin_template_id', 'origin_ref'],
      uoms.map((u) => [
        tenantId, rowId(tenantId, `uom:${u.code}`), writeId, hlcClock.next(),
        u.code, u.name, u.dimension, u.qtyScale, GENERIC_TEMPLATE_ID, `uom:${u.code}`,
      ]),
    );
  }

  // --- location_types (vocabulary, never platform logic) ----------------------
  {
    const writeId = await moduleWrite(tx, tenantId, 'location_types');
    await batchInsert(
      tx,
      'app.location_type',
      ['tenant_id', 'id', 'write_id', 'hlc', 'code', 'name', 'origin_template_id', 'origin_ref'],
      GENERIC_LOCATION_TYPES.map((t) => [
        tenantId, rowId(tenantId, `loctype:${t.code}`), writeId, hlcClock.next(),
        t.code, t.name, GENERIC_TEMPLATE_ID, `loctype:${t.code}`,
      ]),
    );
  }

  // --- movement_reasons --------------------------------------------------------
  {
    const writeId = await moduleWrite(tx, tenantId, 'movement_reasons');
    await batchInsert(
      tx,
      'app.movement_reason',
      ['tenant_id', 'id', 'write_id', 'hlc', 'code', 'name', 'origin_template_id', 'origin_ref'],
      MOVEMENT_REASONS.map((r) => [
        tenantId, rowId(tenantId, `reason:${r.code}`), writeId, hlcClock.next(),
        r.code, r.name, GENERIC_TEMPLATE_ID, `reason:${r.code}`,
      ]),
    );
  }

  // --- price_lists (structure only — templates NEVER seed prices) --------------
  // One list, so a counter binds it without asking. In force from the day the
  // tenant was registered; the currency is the tenant's pack's.
  {
    const writeId = await moduleWrite(tx, tenantId, 'price_lists');
    await batchInsert(
      tx,
      'app.price_list',
      ['tenant_id', 'id', 'write_id', 'hlc', 'code', 'name', 'is_tax_inclusive', 'currency_code',
       'priority', 'location_id', 'effective_from', 'effective_to', 'origin_template_id', 'origin_ref'],
      [[
        tenantId, rowId(tenantId, 'pricelist:RETAIL'), writeId, hlcClock.next(),
        'RETAIL', 'Retail', true, row.currency_code, 10, null, row.since, null,
        GENERIC_TEMPLATE_ID, 'pricelist:RETAIL',
      ]],
    );
  }

  // --- tender_methods ----------------------------------------------------------
  {
    const writeId = await moduleWrite(tx, tenantId, 'tender_methods');
    await batchInsert(
      tx,
      'app.tender_method',
      ['tenant_id', 'id', 'write_id', 'hlc', 'code', 'name', 'posting_role', 'requires_reference',
       'is_active', 'sort_order', 'origin_template_id', 'origin_ref'],
      TEMPLATE_TENDER_METHODS.map((m) => [
        tenantId, rowId(tenantId, `tender:${m.ref}`), writeId, hlcClock.next(),
        m.code, m.name, m.postingRole, m.requiresReference, true, m.sortOrder,
        GENERIC_TEMPLATE_ID, `tender:${m.ref}`,
      ]),
    );
  }

  // --- roles ---------------------------------------------------------------------
  {
    const writeId = await moduleWrite(tx, tenantId, 'roles');
    await batchInsert(
      tx,
      'app.role',
      ['tenant_id', 'id', 'write_id', 'hlc', 'name', 'description', 'is_owner', 'origin_template_id', 'origin_ref'],
      GENERIC_ROLES.map((r) => [
        tenantId, rowId(tenantId, `role:${r.ref}`), writeId, hlcClock.next(),
        r.name, r.description, r.isOwner, GENERIC_TEMPLATE_ID, `role:${r.ref}`,
      ]),
    );
    const perms: unknown[][] = [];
    for (const r of GENERIC_ROLES) {
      for (const perm of r.permissions) {
        perms.push([
          tenantId, rowId(tenantId, `roleperm:${r.ref}:${perm.code}`), writeId, hlcClock.next(),
          rowId(tenantId, `role:${r.ref}`), perm.code, perm.bound ? JSON.stringify(perm.bound) : null,
        ]);
      }
    }
    await batchInsert(
      tx,
      'app.role_permission',
      ['tenant_id', 'id', 'write_id', 'hlc', 'role_id', 'permission_code', 'bound'],
      perms,
    );
  }

  // --- sequence_defaults (0037) ----------------------------------------------------
  {
    const writeId = await moduleWrite(tx, tenantId, 'sequence_defaults');
    await batchInsert(
      tx,
      'app.sequence_default',
      ['tenant_id', 'id', 'write_id', 'hlc', 'sequence_key', 'block_size', 'number_format', 'number_prefix',
       'origin_template_id', 'origin_ref'],
      [[
        tenantId, rowId(tenantId, 'seqdefault:RECEIPT'), writeId, hlcClock.next(),
        'RECEIPT', 500, '{location_code}-{prefix}-{n:06d}', 'RCT', GENERIC_TEMPLATE_ID, 'seqdefault:RECEIPT',
      ]],
    );
  }

  return { templateId: GENERIC_TEMPLATE_ID, templateVersion: GENERIC_TEMPLATE_VERSION };
}
