/**
 * The console's client for /operator/trpc: tRPC v11 over plain fetch, in the
 * superjson envelope (`{json: input}` in, `{result:{data:{json}}}` out) — the
 * same wire the PWA speaks, without a client library in the bundle.
 *
 * Any 401/403 means this tab no longer holds an operator session: the caller
 * is told to sign in again, never to retry.
 */
import { authorize, SignedOut, type AuthDeps } from './auth';
import type {
  ActivateResult,
  Jurisdiction,
  Lead,
  LeadDefaults,
  LeadDetail,
  LeadList,
  LeadStatus,
  SettableLeadStatus,
  ProvisionInput,
  ProvisionResult,
  ReissueResult,
  StatusResult,
  TemplateMeta,
  TenantDetail,
  TenantStatus,
  TenantSummary,
} from './types';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function errorOf(body: unknown, status: number): ApiError {
  const err = (body as { error?: { json?: { message?: unknown; data?: { code?: unknown } } } } | null)?.error?.json;
  const message = typeof err?.message === 'string' ? err.message : `the API refused (${status})`;
  const code = typeof err?.data?.code === 'string' ? err.data.code : null;
  return new ApiError(message, code, status);
}

async function call<T>(deps: AuthDeps, method: 'GET' | 'POST', path: string, input: unknown): Promise<T> {
  const serialized = JSON.stringify({ json: input });
  const base = `${deps.apiUrl}/operator/trpc/${path}`;
  const url = method === 'GET' ? `${base}?${new URLSearchParams({ input: serialized }).toString()}` : base;
  const headers = await authorize(deps, method, url);
  let res: Response;
  try {
    res = await (deps.fetchFn ?? fetch)(url, {
      method,
      headers: { ...headers, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      ...(method === 'POST' ? { body: serialized } : {}),
    });
  } catch {
    throw new ApiError('the API could not be reached', 'NETWORK', 0);
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.status === 401 || res.status === 403) throw new SignedOut('your operator session has ended — sign in again');
  if (!res.ok) throw errorOf(body, res.status);
  const data = (body as { result?: { data?: unknown } } | null)?.result?.data;
  if (typeof data !== 'object' || data === null || !('json' in data) || 'meta' in data) {
    throw new ApiError('the API answered in an unexpected shape', 'MALFORMED', res.status);
  }
  return (data as { json: T }).json;
}

export function operatorApi(deps: AuthDeps) {
  const q = <T>(path: string, input?: unknown) => call<T>(deps, 'GET', path, input);
  const m = <T>(path: string, input: unknown) => call<T>(deps, 'POST', path, input);
  return {
    whoami: () => q<{ issuer: string; subject: string }>('whoami'),
    jurisdictions: () => q<Jurisdiction[]>('catalog.jurisdictions'),
    templates: () => q<TemplateMeta[]>('catalog.templates'),
    listTenants: (filter: { status?: TenantStatus; q?: string } = {}) =>
      q<TenantSummary[]>('tenants.list', Object.keys(filter).length > 0 ? filter : undefined),
    getTenant: (tenantId: string) => q<TenantDetail>('tenants.get', { tenantId }),
    provision: (input: ProvisionInput) => m<ProvisionResult>('tenants.provision', input),
    activate: (tenantId: string) => m<ActivateResult>('tenants.activate', { tenantId }),
    suspend: (tenantId: string, reason: string) => m<StatusResult>('tenants.suspend', { tenantId, reason }),
    reactivate: (tenantId: string) => m<StatusResult>('tenants.reactivate', { tenantId }),
    reissueOnboardingLink: (tenantId: string) => m<ReissueResult>('tenants.reissueOnboardingLink', { tenantId }),
    listLeads: (filter: { status?: LeadStatus; q?: string; before?: string } = {}) =>
      q<LeadList>('leads.list', Object.keys(filter).length > 0 ? filter : undefined),
    getLead: (leadId: string) => q<LeadDetail>('leads.get', { leadId }),
    setLeadStatus: (leadId: string, status: SettableLeadStatus) => m<Lead>('leads.setStatus', { leadId, status }),
    /** Prefills for New business. Writes nothing. */
    leadDefaults: (leadId: string) => q<LeadDefaults>('leads.convert', { leadId }),
  };
}

export type OperatorApi = ReturnType<typeof operatorApi>;
