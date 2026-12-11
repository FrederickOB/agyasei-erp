/**
 * The starter templates an operator can provision from (ADR-0006).
 *
 * A template is SEED DATA applied once, creating ordinary editable rows — it
 * is never consulted again, and no code path asks "which template is this
 * tenant on?" (CLAUDE.md §2.9). This registry only maps an id an operator
 * picks to the applier that writes those rows. The generic template arrives
 * in PR D; adding it is one entry here.
 */
import { TEMPLATE_ID, TEMPLATE_JURISDICTION, TEMPLATE_VERSION, applyTemplate } from '@erp/db/seed';
import type { Queryable } from '../db.js';

export interface StarterTemplate {
  readonly id: string;
  readonly version: number;
  /** What the operator sees in the wizard. */
  readonly name: string;
  readonly description: string;
  /** The jurisdiction pack its tax codes and chart assume. */
  readonly jurisdictionCode: string;
  apply(tx: Queryable, tenantId: string): Promise<{ templateVersion: number }>;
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
      return { templateVersion: r.templateVersion };
    },
  },
];

export const TEMPLATE_IDS = TEMPLATES.map((t) => t.id) as [string, ...string[]];

export function templateById(id: string): StarterTemplate | undefined {
  return TEMPLATES.find((t) => t.id === id);
}

export function listTemplates(): readonly Omit<StarterTemplate, 'apply'>[] {
  return TEMPLATES.map(({ apply: _apply, ...meta }) => meta);
}
