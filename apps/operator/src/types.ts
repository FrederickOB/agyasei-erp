/**
 * What /operator/trpc returns (apps/api/src/operator/router.ts). Kept by hand:
 * the console must not import the API's server code into a browser bundle.
 * The API test suite pins these shapes; a drift shows up as an e2e failure.
 */

export const TENANT_STATUSES = ['provisioning', 'active', 'suspended', 'migrating', 'offboarding', 'offboarded', 'abandoned'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export interface Jurisdiction {
  readonly code: string;
  readonly name: string;
  readonly currencyCode: string;
}

export interface TemplateMeta {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  /** null: serves any jurisdiction pack. */
  readonly jurisdictionCode: string | null;
}

export interface TenantSummary {
  readonly tenantId: string;
  readonly slug: string;
  readonly legalName: string;
  readonly status: TenantStatus;
  readonly jurisdictionCode: string;
  readonly templateId: string | null;
  readonly createdAt: string;
  readonly activatedAt: string | null;
  readonly suspendedAt: string | null;
  readonly devicesEver: number;
  readonly devicesActive: number;
  readonly usersActive: number;
  readonly locations: number;
  readonly lastSeenAt: string | null;
  readonly ownerInviteState: string;
  readonly canActivate: boolean;
}

export interface TenantDetail extends TenantSummary {
  readonly suspendReason: string | null;
  readonly readiness: { readonly ratesInForce: number; readonly unconfirmedTaxCodes: readonly string[]; readonly canActivate: boolean };
  readonly provisioningSteps: readonly { readonly step: string; readonly at: string | null }[];
  readonly audit: readonly { readonly at: string; readonly action: string; readonly operator: string; readonly detail: unknown }[];
}

export type FormFactor = 'tablet' | 'phone' | 'laptop';

export interface ProvisionInput {
  readonly idempotencyKey: string;
  readonly legalName: string;
  readonly slug: string;
  readonly jurisdictionCode: string;
  readonly templateId: string;
  readonly timezone: string;
  readonly owner: { readonly displayName: string; readonly email: string; readonly phone?: string };
  readonly firstDevice: {
    readonly label: string;
    readonly formFactor: FormFactor;
    readonly location: 'head_office' | 'first_outlet';
    readonly firstOutletName?: string;
    readonly firstOutletCode?: string;
  };
  /** The demo request this business came from; converted once provisioning succeeds. */
  readonly leadId?: string;
}

export interface ProvisionResult {
  readonly tenantId: string;
  readonly onboardingLink: string | null;
  readonly expiresAt: string | null;
  readonly completed: readonly string[];
}

export interface ActivateResult {
  readonly tenantId: string;
  readonly status: 'active';
  readonly alreadyActive: boolean;
}

export interface StatusResult {
  readonly tenantId: string;
  readonly status: string;
}

export interface ReissueResult {
  readonly tenantId: string;
  readonly onboardingLink: string;
  readonly expiresAt: string;
}

export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'converted', 'rejected'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
/** What an operator may set by hand; `converted` comes only from provisioning. */
export type SettableLeadStatus = Exclude<LeadStatus, 'converted'>;

export interface Lead {
  readonly leadId: string;
  readonly createdAt: string;
  readonly name: string;
  readonly company: string;
  readonly email: string;
  readonly phone: string | null;
  readonly countryCode: string;
  readonly outletsBand: string;
  readonly message: string | null;
  readonly source: string;
  readonly status: LeadStatus;
  readonly statusChangedAt: string | null;
  readonly convertedTenantId: string | null;
}

export interface LeadList {
  readonly rows: readonly Lead[];
  readonly counts: Readonly<Record<LeadStatus, number>>;
  readonly nextBefore: string | null;
}

export interface LeadDetail {
  readonly lead: Lead;
  readonly audit: readonly { readonly at: string; readonly action: string; readonly operator: string; readonly detail: unknown }[];
}

export interface LeadDefaults {
  readonly leadId: string;
  readonly legalName: string;
  /** null when no jurisdiction pack with the lead's country code is provisioned. */
  readonly jurisdictionCode: string | null;
  readonly owner: { readonly displayName: string; readonly email: string; readonly phone: string | null };
}
