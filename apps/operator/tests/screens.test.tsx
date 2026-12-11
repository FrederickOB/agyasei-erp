/**
 * The console's screens against a stub API: what an operator sees, and that
 * the provision form keeps ONE idempotency key across retries.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OperatorApi } from '../src/api';
import { AppProvider } from '../src/app-context';
import { App } from '../src/App';
import { memoryKeyStore, type AuthDeps, type OperatorSession } from '../src/auth';
import { problems, toInput } from '../src/screens/NewTenant';
import { slugify } from '../src/format';
import type { ProvisionInput, TenantDetail, TenantSummary } from '../src/types';

const SESSION: OperatorSession = { accessToken: 't', expiresAt: '2999-01-01T00:00:00Z', operator: { issuer: 'https://idp.test', subject: 'ama' } };
const T1 = '0190f000-0000-7000-8000-000000000001';

const summary = (over: Partial<TenantSummary> = {}): TenantSummary => ({
  tenantId: T1,
  slug: 'kumasi-blocks',
  legalName: 'Kumasi Blocks Ltd',
  status: 'provisioning',
  jurisdictionCode: 'GH',
  templateId: 'generic-distribution',
  createdAt: '2026-12-01 10:00:00+00',
  activatedAt: null,
  suspendedAt: null,
  devicesEver: 0,
  devicesActive: 0,
  usersActive: 1,
  locations: 2,
  lastSeenAt: null,
  ownerInviteState: 'live',
  canActivate: false,
  ...over,
});

const detail = (over: Partial<TenantDetail> = {}): TenantDetail => ({
  ...summary(),
  suspendReason: null,
  readiness: { ratesInForce: 4, unconfirmedTaxCodes: ['NHIL', 'VAT'], canActivate: false },
  provisioningSteps: [
    { step: 'registry', at: '2026-12-01 10:00:00+00' },
    { step: 'owner_invite', at: '2026-12-01 10:00:01+00' },
  ],
  audit: [],
  ...over,
});

function stubApi(over: Partial<OperatorApi> = {}): OperatorApi {
  return {
    whoami: vi.fn(async () => ({ issuer: 'i', subject: 's' })),
    jurisdictions: vi.fn(async () => [{ code: 'GH', name: 'Ghana', currencyCode: 'GHS' }]),
    templates: vi.fn(async () => [
      { id: 'generic-distribution', version: 1, name: 'General distribution', description: 'Any catalogue.', jurisdictionCode: null },
      { id: 'construction-gh', version: 3, name: 'Construction materials', description: 'Hardware.', jurisdictionCode: 'GH' },
      { id: 'other-ke', version: 1, name: 'Kenyan thing', description: 'Elsewhere.', jurisdictionCode: 'KE' },
    ]),
    listTenants: vi.fn(async () => [summary(), summary({ tenantId: 'x', slug: 'accra', legalName: 'Accra Co', status: 'active' })]),
    getTenant: vi.fn(async () => detail()),
    provision: vi.fn(async () => ({ tenantId: T1, onboardingLink: 'https://app.test/onboard?token=abc', expiresAt: '2026-12-08T10:00:00Z', completed: [] })),
    activate: vi.fn(async () => ({ tenantId: T1, status: 'active' as const, alreadyActive: false })),
    suspend: vi.fn(async () => ({ tenantId: T1, status: 'suspended' })),
    reactivate: vi.fn(async () => ({ tenantId: T1, status: 'active' })),
    reissueOnboardingLink: vi.fn(async () => ({ tenantId: T1, onboardingLink: 'https://app.test/onboard?token=new', expiresAt: '2026-12-08T10:00:00Z' })),
    ...over,
  };
}

function mount(api: OperatorApi, path = '/', session: OperatorSession | null = SESSION) {
  window.history.replaceState(null, '', path);
  const auth: AuthDeps = { apiUrl: 'https://api.test', keys: memoryKeyStore(), storage: window.sessionStorage };
  return render(
    <AppProvider services={{ api, auth, origin: 'https://ops.test', assign: vi.fn() }} initialSession={session}>
      <App />
    </AppProvider>,
  );
}

beforeEach(() => window.sessionStorage.clear());
afterEach(() => cleanup());

describe('without a session', () => {
  it('shows only the sign-in card, and calls nothing', () => {
    const api = stubApi();
    mount(api, '/', null);
    expect(screen.getByRole('heading', { name: 'Operator console' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(api.listTenants).not.toHaveBeenCalled();
  });
});

describe('the business list', () => {
  it('lists tenants with status and owner state, and filters by status', async () => {
    const api = stubApi();
    mount(api);
    expect(await screen.findByText('Kumasi Blocks Ltd')).toBeTruthy();
    expect(screen.getByText('Accra Co')).toBeTruthy();
    expect(screen.getAllByText('Setting up').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Link sent, not used yet')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Suspended' }));
    await waitFor(() => expect(api.listTenants).toHaveBeenLastCalledWith({ status: 'suspended' }));
  });

  it('opens a business on click', async () => {
    const api = stubApi();
    mount(api);
    fireEvent.click(await screen.findByText('Kumasi Blocks Ltd'));
    await waitFor(() => expect(api.getTenant).toHaveBeenCalledWith(T1));
    expect(window.location.pathname).toBe(`/tenants/${T1}`);
  });
});

describe('a business', () => {
  it('names the unconfirmed tax rates and will not offer activation', async () => {
    mount(stubApi(), `/tenants/${T1}`);
    const gate = await screen.findByTestId('tax-gate');
    expect(gate.textContent).toContain('NHIL, VAT');
    expect(gate.textContent).toContain('confirmed outside this console');
    expect((screen.getByRole('button', { name: 'Activate' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('activates after a confirmation, once the rates are confirmed', async () => {
    const api = stubApi({ getTenant: vi.fn(async () => detail({ canActivate: true, readiness: { ratesInForce: 4, unconfirmedTaxCodes: [], canActivate: true } })) });
    mount(api, `/tenants/${T1}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Activate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, activate' }));
    await waitFor(() => expect(api.activate).toHaveBeenCalledWith(T1));
  });

  it('will not suspend without a reason', async () => {
    const api = stubApi();
    mount(api, `/tenants/${T1}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Suspend…' }));
    const go = screen.getByRole('button', { name: 'Suspend business' }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unpaid since October' } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(api.suspend).toHaveBeenCalledWith(T1, 'Unpaid since October'));
  });

  it('issues a fresh onboarding link and shows it to copy', async () => {
    const api = stubApi();
    mount(api, `/tenants/${T1}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Issue a fresh link' }));
    const field = (await screen.findByLabelText('Onboarding link')) as HTMLInputElement;
    expect(field.value).toBe('https://app.test/onboard?token=new');
  });

  it('does not offer a link once the first device is enrolled', async () => {
    mount(stubApi({ getTenant: vi.fn(async () => detail({ devicesEver: 1, ownerInviteState: 'redeemed' })) }), `/tenants/${T1}`);
    expect(await screen.findByText(/first device is enrolled/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Issue a fresh link' })).toBeNull();
  });
});

describe('provisioning', () => {
  it('offers only templates that serve the chosen jurisdiction', async () => {
    mount(stubApi(), '/new');
    const select = (await screen.findByRole('combobox', { name: 'Jurisdiction' })) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(2));
    fireEvent.change(select, { target: { value: 'GH' } });
    expect(screen.getByText('General distribution')).toBeTruthy();
    expect(screen.getByText('Construction materials')).toBeTruthy();
    expect(screen.queryByText('Kenyan thing')).toBeNull();
  });

  it('retries a failed submit with the SAME idempotency key, then shows the link', async () => {
    const keys: string[] = [];
    let n = 0;
    const api = stubApi({
      provision: vi.fn(async (input: ProvisionInput) => {
        keys.push(input.idempotencyKey);
        n += 1;
        if (n === 1) throw new Error('the API could not be reached');
        return { tenantId: T1, onboardingLink: 'https://app.test/onboard?token=abc', expiresAt: '2026-12-08T10:00:00Z', completed: ['identity'] };
      }),
    });
    mount(api, '/new');
    await screen.findByRole('combobox', { name: 'Jurisdiction' });
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Jurisdiction' }) as HTMLSelectElement).options.length).toBe(2));
    const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type('Legal name', 'Tamale Hardware & Sons');
    expect((screen.getByLabelText('Slug') as HTMLInputElement).value).toBe('tamale-hardware-and-sons');
    fireEvent.change(screen.getByRole('combobox', { name: 'Jurisdiction' }), { target: { value: 'GH' } });
    fireEvent.click(screen.getByRole('radio', { name: /General distribution/ }));
    type('Time zone', 'Africa/Accra');
    type('Full name', 'Abena Owusu');
    type('Email', 'abena@example.test');
    type('Branch name', 'Tamale main');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create business' }));
    });
    expect(await screen.findByText(/resumes this same business/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });
    expect(((await screen.findByLabelText('Onboarding link')) as HTMLInputElement).value).toBe('https://app.test/onboard?token=abc');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('validates before calling, and shapes the input the API expects', () => {
    const d = {
      legalName: ' Ho Cement ',
      slug: 'ho-cement',
      slugTouched: false,
      jurisdictionCode: 'GH',
      templateId: 'generic-distribution',
      timezone: 'Africa/Accra',
      ownerName: 'Kofi',
      ownerEmail: 'kofi@example.test',
      ownerPhone: '',
      deviceLabel: 'Tablet',
      formFactor: 'tablet' as const,
      location: 'head_office' as const,
      outletName: '',
      outletCode: 'MAIN',
    };
    expect(problems(d)).toEqual({});
    expect(problems({ ...d, slug: '-bad', ownerEmail: 'no', location: 'first_outlet', outletCode: 'way-too-long-code-x' })).toMatchObject({
      slug: expect.any(String),
      ownerEmail: expect.any(String),
      outletName: expect.any(String),
      outletCode: expect.any(String),
    });
    const input = toInput(d, 'k');
    expect(input.legalName).toBe('Ho Cement');
    expect(input.owner).toEqual({ displayName: 'Kofi', email: 'kofi@example.test' });
    expect(input.firstDevice).toEqual({ label: 'Tablet', formFactor: 'tablet', location: 'head_office' });
  });

  it('derives a slug the API accepts', () => {
    expect(slugify('Ébène & Co. — Kumasi')).toBe('ebene-and-co-kumasi');
    expect(slugify('  --A--  ')).toBe('a');
    expect(slugify('x'.repeat(80))).toHaveLength(63);
  });
});
