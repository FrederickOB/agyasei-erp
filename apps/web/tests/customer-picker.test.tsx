// @vitest-environment jsdom
/**
 * Choosing the customer for a credit sale (features/counter/CustomerPicker.tsx)
 * and adding a new one from the counter (TenderPanel + OpenAccountForm).
 *
 *  - The list narrows as you type, by name, code or phone, the way the
 *    catalogue search does (case, spaces and separators ignored).
 *  - A tap or Enter chooses; typing again un-chooses, so the sale can never go
 *    up under a customer the box no longer names.
 *  - "Add new customer" is the LAST option, and only for a session that may
 *    open credit accounts. It opens the add-customer sheet; what was typed
 *    becomes the name; the customer and their account are created in ONE
 *    request (`credit.openAccount` with `newCustomer`); the new customer is
 *    chosen straight away, before sync has brought them to the device.
 *  - The on-account method's tile reads "Credit", whatever the tenant named it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import type { ApiCallOptions, ApiFetch } from '../src/data/api/client';
import { CAPABILITY, type PermissionsState } from '../src/data/api/session';
import type { CreditCustomer } from '../src/data/queries/customers';
import type { TenderMethod } from '../src/data/queries/tender-methods';
import { Counter } from '../src/features/counter/Counter';
import { CustomerPicker, MAX_SHOWN } from '../src/features/counter/CustomerPicker';
import { TenderPanel, type AddCustomerAccess, type TenderSubmission } from '../src/features/counter/TenderPanel';
import { CurrencyProvider } from '../src/money/CurrencyContext';
import { DEV_PLACEHOLDER_CURRENCY } from '../src/data/seed';
import { provisionDevice, seedCustomer, seedProduct, seedTenderMethods } from './helpers/fixtures';
import { openTestDb } from './helpers/node-db';

const ENDPOINT = { url: 'http://api.test', bearer: 'test-bearer' };
const LOC = '019b0000-0000-7000-8000-0000000000a1';
const DAY = '2026-08-21';

const KOFI: CreditCustomer = { id: 'c-kofi', code: 'CU-001', name: 'Kofi Buildings', phone: '024 412 3456' };
const AMA: CreditCustomer = { id: 'c-ama', code: 'CU-002', name: 'Ama Hardware', phone: null };
const YAW: CreditCustomer = { id: 'c-yaw', code: 'SITE-7', name: 'Yaw Contractors', phone: '0201112222' };
const CUSTOMERS = [AMA, KOFI, YAW];

const CASH: TenderMethod = {
  id: 'm-cash', name: 'Notes and coins', isCash: true, isOnAccount: false, requiresReference: false, settlement: 'IMMEDIATE',
};
const ACCOUNT: TenderMethod = {
  id: 'm-acct', name: 'Credit', isCash: false, isOnAccount: true, requiresReference: false, settlement: 'ON_ACCOUNT',
};

function setLayout(wide: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: wide, media: query, onchange: null,
      addEventListener: () => undefined, removeEventListener: () => undefined,
      addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
    }),
  });
}

beforeEach(() => setLayout(true));
afterEach(cleanup);

/** The picker as a screen would hold it: the chosen id lives outside. */
function Harness({
  customers = CUSTOMERS,
  onAddNew,
  onChosen,
}: {
  readonly customers?: readonly CreditCustomer[];
  readonly onAddNew?: (typed: string) => void;
  readonly onChosen?: (id: string) => void;
}): ReactElement {
  const [value, setValue] = useState('');
  return (
    <CustomerPicker
      label="Customer"
      customers={customers}
      value={value}
      onChange={(id) => {
        setValue(id);
        onChosen?.(id);
      }}
      {...(onAddNew === undefined ? {} : { onAddNew })}
    />
  );
}

const box = (): HTMLInputElement => screen.getByRole('combobox', { name: 'Customer' }) as HTMLInputElement;
const optionNames = (): string[] =>
  screen.queryAllByRole('option').map((o) => o.querySelector('.combo-option-name')?.textContent ?? '');

describe('the customer picker', () => {
  it('opens on a tap with every customer, and narrows by name, code or phone as you type', () => {
    render(<Harness />);
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(box());
    expect(optionNames()).toEqual(['Ama Hardware', 'Kofi Buildings', 'Yaw Contractors']);

    fireEvent.change(box(), { target: { value: 'kofi b' } });
    expect(optionNames()).toEqual(['Kofi Buildings']);
    fireEvent.change(box(), { target: { value: 'site7' } }); // code, separators ignored
    expect(optionNames()).toEqual(['Yaw Contractors']);
    fireEvent.change(box(), { target: { value: '0244123' } }); // phone, spaces ignored
    expect(optionNames()).toEqual(['Kofi Buildings']);
    fireEvent.change(box(), { target: { value: 'zzz' } });
    expect(optionNames()).toEqual([]);
    expect(screen.getByRole('status').textContent).toContain('No customer matches “zzz”');
  });

  it('a tap chooses: the box then shows the name and the list closes', () => {
    const chosen: string[] = [];
    render(<Harness onChosen={(id) => chosen.push(id)} />);
    fireEvent.click(box());
    fireEvent.change(box(), { target: { value: 'yaw' } });
    fireEvent.click(screen.getByRole('option', { name: /Yaw Contractors/ }));
    expect(chosen).toEqual(['c-yaw']);
    expect(box().value).toBe('Yaw Contractors');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('the keyboard works: arrows move, Enter chooses, Escape closes', () => {
    const chosen: string[] = [];
    render(<Harness onChosen={(id) => chosen.push(id)} />);
    fireEvent.keyDown(box(), { key: 'ArrowDown' }); // opens on the first
    expect(box().getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    const active = box().getAttribute('aria-activedescendant');
    expect(document.getElementById(active ?? '')?.textContent).toContain('Kofi Buildings');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(chosen).toEqual(['c-kofi']);

    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('typing after choosing UN-chooses — the box never names someone other than who is chosen', () => {
    const chosen: string[] = [];
    render(<Harness onChosen={(id) => chosen.push(id)} />);
    fireEvent.click(box());
    fireEvent.click(screen.getByRole('option', { name: /Ama Hardware/ }));
    fireEvent.change(box(), { target: { value: 'Ama Hardware x' } });
    expect(chosen).toEqual(['c-ama', '']);
  });

  it('offers "Add new customer" LAST, only when it may, and hands over what was typed', () => {
    const { unmount } = render(<Harness />);
    fireEvent.click(box());
    expect(screen.queryByRole('option', { name: /new customer/ })).toBeNull();
    unmount();

    const onAddNew = vi.fn();
    render(<Harness onAddNew={onAddNew} />);
    fireEvent.click(box());
    const options = screen.getAllByRole('option');
    expect(options[options.length - 1]!.textContent).toBe('Add new customer');

    fireEvent.change(box(), { target: { value: 'Esi Blocks ' } });
    // No match — and adding is still right there.
    fireEvent.click(screen.getByRole('option', { name: 'Add “Esi Blocks” as a new customer' }));
    expect(onAddNew).toHaveBeenCalledWith('Esi Blocks');
  });

  it('a long list shows the first part and says how to narrow it', () => {
    const many = Array.from({ length: MAX_SHOWN + 5 }, (_, i): CreditCustomer => ({
      id: `c-${String(i)}`, code: `K-${String(i)}`, name: `Customer ${String(i).padStart(3, '0')}`, phone: null,
    }));
    render(<Harness customers={many} />);
    fireEvent.click(box());
    expect(screen.getAllByRole('option')).toHaveLength(MAX_SHOWN);
    expect(screen.getByText(/Showing 50 of 55/)).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Adding a customer from the payment screen
// ---------------------------------------------------------------------------

function panel(opts: {
  readonly addCustomer?: AddCustomerAccess;
  readonly onComplete?: (s: TenderSubmission) => void;
}): ReactElement {
  return (
    <CurrencyProvider spec={DEV_PLACEHOLDER_CURRENCY}>
      <TenderPanel
        pricing={{ grossMinor: 186_000n, isTaxInclusive: false, breakdown: null }}
        methods={[CASH, ACCOUNT]}
        customers={CUSTOMERS}
        canSellOnAccount
        onComplete={opts.onComplete ?? (() => undefined)}
        onBack={() => undefined}
        {...(opts.addCustomer === undefined ? {} : { addCustomer: opts.addCustomer })}
      />
    </CurrencyProvider>
  );
}

describe('adding a new customer from the payment screen', () => {
  it('opens the add-customer sheet, creates customer AND account in one request, and chooses them', async () => {
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    const fetchFn: ApiFetch = (url, init) => {
      const body = (JSON.parse(init.body ?? '{}') as { json: Record<string, unknown> }).json;
      sent.push({ path: new URL(url).pathname, body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            result: {
              data: {
                json: {
                  accountId: 'acct-new', customerId: 'c-new', termsDays: 30,
                  feeRateBpPerMonth: 0, creditLimitMinor: '500000',
                },
              },
            },
          }),
      });
    };
    const done: TenderSubmission[] = [];
    render(panel({
      addCustomer: { apiOptions: { endpoint: ENDPOINT, fetchFn }, canSetLimit: true },
      onComplete: (s) => done.push(s),
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Credit' }));
    fireEvent.click(box());
    fireEvent.change(box(), { target: { value: 'Esi Blocks' } });
    fireEvent.click(screen.getByRole('option', { name: /Add “Esi Blocks” as a new customer/ }));

    const sheet = await screen.findByRole('dialog', { name: 'Add a new customer' });
    const name = within(sheet).getByLabelText('Customer name') as HTMLInputElement;
    expect(name.value).toBe('Esi Blocks');
    expect(document.activeElement).toBe(name); // focus goes to the name, not the close button
    fireEvent.change(within(sheet).getByLabelText('Phone'), { target: { value: '0551234567' } });
    fireEvent.change(within(sheet).getByLabelText('Credit limit'), { target: { value: '5000' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add customer' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe('/trpc/credit.openAccount');
    expect(sent[0]!.body).toMatchObject({
      newCustomer: { name: 'Esi Blocks', phone: '0551234567', code: expect.stringMatching(/^C-[0-9A-F]{6}$/) },
      creditLimitMinor: '500000',
      termsDays: 30,
    });
    expect(sent[0]!.body).not.toHaveProperty('customerId');

    // Chosen straight away — sync has not brought them to the device yet.
    expect(box().value).toBe('Esi Blocks');
    const complete = screen.getByRole('button', { name: 'Complete sale' }) as HTMLButtonElement;
    expect(complete.disabled).toBe(false);
    fireEvent.click(complete);
    expect(done).toHaveLength(1);
    expect(done[0]!.customerId).toBe('c-new');
    expect(done[0]!.tenders.map((t) => t.method.settlement)).toEqual(['ON_ACCOUNT']);
  });

  it('says so, and keeps the sheet open, when the office cannot be reached', async () => {
    render(panel({
      addCustomer: {
        apiOptions: { endpoint: ENDPOINT, fetchFn: () => Promise.reject(new Error('no radio')) },
        canSetLimit: true,
      },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Credit' }));
    fireEvent.click(box());
    fireEvent.click(screen.getByRole('option', { name: 'Add new customer' }));
    const sheet = await screen.findByRole('dialog', { name: 'Add a new customer' });
    fireEvent.change(within(sheet).getByLabelText('Customer name'), { target: { value: 'Esi Blocks' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add customer' }));
    expect((await within(sheet).findByRole('alert')).textContent).toMatch(/Not saved/);
    expect(screen.getByRole('dialog', { name: 'Add a new customer' })).toBeTruthy();
    expect(box().value).toBe('');
  });

  it('a name is required, and nothing is sent without one', async () => {
    const fetchFn = vi.fn<ApiFetch>();
    render(panel({ addCustomer: { apiOptions: { endpoint: ENDPOINT, fetchFn }, canSetLimit: true } }));
    fireEvent.click(screen.getByRole('button', { name: 'Credit' }));
    fireEvent.click(box());
    fireEvent.click(screen.getByRole('option', { name: 'Add new customer' }));
    const sheet = await screen.findByRole('dialog', { name: 'Add a new customer' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add customer' }));
    expect((await within(sheet).findByRole('alert')).textContent).toContain('Type the customer’s name');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('without the access, there is no "Add new customer" option', () => {
    render(panel({}));
    fireEvent.click(screen.getByRole('button', { name: 'Credit' }));
    fireEvent.click(box());
    expect(optionNames()).toEqual(['Ama Hardware', 'Kofi Buildings', 'Yaw Contractors']);
  });
});

// ---------------------------------------------------------------------------
// The counter decides who is offered it
// ---------------------------------------------------------------------------

function holding(codes: readonly string[]): PermissionsState {
  return {
    status: 'live',
    asOfMs: 0,
    snapshot: { userId: 'u1', grants: codes.map((code) => ({ code, locationId: LOC })), codes: [...codes], locationIds: [LOC] },
  };
}

async function toCreditPayment(permissions: PermissionsState, apiOptions?: ApiCallOptions): Promise<HTMLElement> {
  const db = openTestDb();
  const d = await provisionDevice(db, { locationId: LOC, till: DAY, timeZone: 'UTC' });
  await seedProduct(db, { code: 'P-1', name: 'Cement 50kg', uomLabel: 'bag', unitPriceE4: 620_000_000n, priceListId: d.priceListId });
  await seedTenderMethods(db); // the tenant calls its account method "Tab"
  await seedCustomer(db, { code: 'CU-001', name: 'Kofi Buildings' });
  render(
    <CurrencyProvider spec={DEV_PLACEHOLDER_CURRENCY}>
      <Counter
        db={db}
        permissions={permissions}
        {...(apiOptions === undefined ? {} : { apiOptions })}
        nowIso={() => `${DAY}T09:00:00.000Z`}
      />
    </CurrencyProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /Cement 50kg/ }));
  const take = await screen.findByRole('button', { name: 'Take payment' });
  await waitFor(() => expect((take as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(take);
  const pay = await screen.findByRole('region', { name: 'Payment' });
  fireEvent.click(within(pay).getByRole('button', { name: 'Credit' }));
  return pay;
}

describe('the counter', () => {
  const api: ApiCallOptions = { endpoint: ENDPOINT, fetchFn: () => Promise.reject(new Error('no radio')) };

  it('shows the account method as "Credit" — not the tenant’s "Tab" — and offers adding to whoever may open accounts', async () => {
    const pay = await toCreditPayment(
      holding(['sale.record', 'sale.record.credit', CAPABILITY.creditAccountManage]),
      api,
    );
    expect(within(pay).queryByRole('button', { name: 'Tab' })).toBeNull();
    fireEvent.click(within(pay).getByRole('combobox', { name: 'Customer' }));
    expect(within(pay).getByRole('option', { name: /Kofi Buildings/ })).toBeTruthy();
    expect(within(pay).getByRole('option', { name: 'Add new customer' })).toBeTruthy();
  });

  it('offers adding with NO apiOptions too — the app shell passes none, and the client finds the server itself', async () => {
    const pay = await toCreditPayment(holding(['sale.record', 'sale.record.credit', CAPABILITY.creditAccountManage]));
    fireEvent.click(within(pay).getByRole('combobox', { name: 'Customer' }));
    expect(within(pay).getByRole('option', { name: 'Add new customer' })).toBeTruthy();
  });

  it('does not offer adding to a session that may sell on credit but not open accounts', async () => {
    const pay = await toCreditPayment(holding(['sale.record', 'sale.record.credit']), api);
    fireEvent.click(within(pay).getByRole('combobox', { name: 'Customer' }));
    expect(within(pay).getByRole('option', { name: /Kofi Buildings/ })).toBeTruthy();
    expect(within(pay).queryByRole('option', { name: /new customer/ })).toBeNull();
  });
});
