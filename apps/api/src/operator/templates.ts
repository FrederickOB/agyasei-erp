/**
 * The starter templates an operator can provision from (ADR-0006).
 *
 * A template is SEED DATA applied once, creating ordinary editable rows — it
 * is never consulted again, and no code path asks "which template is this
 * tenant on?" (CLAUDE.md §2.9). This registry only maps an id an operator
 * picks to the applier that writes those rows. Anything a caller would want
 * to ask about one template is a CAPABILITY on its entry (`applyPilotLocations`
 * below), never a comparison of ids in the caller.
 */
import {
  GENERIC_TEMPLATE_ID,
  GENERIC_TEMPLATE_VERSION,
  TEMPLATE_ID,
  TEMPLATE_JURISDICTION,
  TEMPLATE_VERSION,
  applyGenericTemplate,
  applyTemplate,
  applyTenant1Locations,
} from '@erp/db/seed';
import type { Queryable } from '../db.js';

export interface StarterTemplate {
  readonly id: string;
  readonly version: number;
  /** What the operator sees in the wizard. */
  readonly name: string;
  readonly description: string;
  /**
   * The jurisdiction pack its tax codes assume, or null when it references no
   * tax code and so serves any pack. Matching is a comparison of data.
   */
  readonly jurisdictionCode: string | null;
  apply(tx: Queryable, tenantId: string): Promise<{ templateVersion: number; founderPendingCount: number }>;
  /**
   * Seeds a pilot tenant's own location network, for templates that ship one
   * as onboarding input (the dev path's `includePilotLocations`). Absent on
   * every other template.
   */
  applyPilotLocations?(tx: Queryable, tenantId: string): Promise<void>;
}

const TEMPLATES: readonly StarterTemplate[] = [
  {
    id: TEMPLATE_ID,
    version: TEMPLATE_VERSION,
    name: 'Construction materials distribution',
    description: 'Roles, catalogue, price lists, tender methods and suppliers for a hardware and cement wholesale/retail network.',
    jurisdictionCode: TEMPLATE_JURISDICTION,
    apply: async (tx, tenantId) => {
      const r = await applyTemplate(tx, tenantId);
      return { templateVersion: r.templateVersion, founderPendingCount: r.founderPending.length };
    },
    applyPilotLocations: (tx, tenantId) => applyTenant1Locations(tx, tenantId),
  },
  {
    id: GENERIC_TEMPLATE_ID,
    version: GENERIC_TEMPLATE_VERSION,
    name: 'General distribution',
    description:
      'Roles, units, a retail price list, tender methods and receipt numbering for any wholesale or retail distributor. No catalogue: the business adds its own products.',
    jurisdictionCode: null,
    apply: async (tx, tenantId) => {
      const r = await applyGenericTemplate(tx, tenantId);
      return { templateVersion: r.templateVersion, founderPendingCount: 0 };
    },
  },
];

export const TEMPLATE_IDS = TEMPLATES.map((t) => t.id) as [string, ...string[]];

export function templateById(id: string): StarterTemplate | undefined {
  return TEMPLATES.find((t) => t.id === id);
}

export function listTemplates(): readonly Omit<StarterTemplate, 'apply' | 'applyPilotLocations'>[] {
  return TEMPLATES.map(({ apply: _apply, applyPilotLocations: _pilot, ...meta }) => meta);
}

/** Does `template` serve a tenant in `jurisdictionCode`? */
export function templateServes(template: StarterTemplate, jurisdictionCode: string): boolean {
  return template.jurisdictionCode === null || template.jurisdictionCode === jurisdictionCode;
}
