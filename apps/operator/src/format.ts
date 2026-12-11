import type { LeadStatus, TenantStatus } from './types';

export function when(iso: string | null, nowMs: number = Date.now()): string {
  if (!iso) return '—';
  const t = Date.parse(iso.includes('T') ? iso : iso.replace(' ', 'T'));
  if (Number.isNaN(t)) return iso;
  const s = Math.round((nowMs - t) / 1000);
  if (s >= 0 && s < 60) return 'just now';
  if (s >= 0 && s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s >= 0 && s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const STATUS_LABEL: Readonly<Record<TenantStatus, string>> = {
  provisioning: 'Setting up',
  active: 'Active',
  suspended: 'Suspended',
  migrating: 'Migrating',
  offboarding: 'Offboarding',
  offboarded: 'Offboarded',
  abandoned: 'Abandoned',
};

/** platform.tenant_ops_summary().owner_invite_state (migration 0036). */
export const INVITE_LABEL: Readonly<Record<string, string>> = {
  live: 'Link sent, not used yet',
  redeemed: 'Owner onboarded',
  expired: 'Link expired',
  superseded: 'Link replaced',
  cancelled: 'Link withdrawn',
  none: 'No link yet',
};

/** A slug from a legal name: lowercase, hyphens, no leading hyphen, ≤ 63. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
}

export function humanStep(step: string): string {
  return step.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

export const LEAD_LABEL: Readonly<Record<LeadStatus, string>> = {
  new: 'New',
  contacted: 'Contacted',
  qualified: 'Qualified',
  converted: 'Became a business',
  rejected: 'Not a fit',
};

/** platform.demo_request.outlets_band (migration 0039). */
export const OUTLETS_LABEL: Readonly<Record<string, string>> = {
  '1': '1 outlet',
  '2-5': '2–5 outlets',
  '6-20': '6–20 outlets',
  '21+': '21+ outlets',
};
