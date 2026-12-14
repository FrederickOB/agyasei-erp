// @vitest-environment jsdom
/**
 * ACCOUNTING RECORDS, GROUP C (Books → Records) — tested for its rules:
 *
 *  1. The accountant's own entries (manual journals, the write-down, the
 *     income-tax charge) are offered only with books.journal.post.
 *  2. A supplier payment carries NO amount: it is the sum of what is set
 *     against each bill, and a bill cannot be paid beyond what it owes.
 *  3. A depreciation run sends back the total it showed, through a month end.
 *  4. A manual journal cannot be posted until it balances, and says so.
 *  5. A loan's schedule must repay what was borrowed before it can be recorded.
 *  6. A dividend declaration sends no account the money moved from.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ApiCallOptions, ApiEndpoint, ApiFetch } from '../src/data/api/client';
import type { PermissionsState } from '../src/data/api/session';
import { DEV_PLACEHOLDER_CURRENCY } from '../src/data/seed';
import { BooksRecords } from '../src/features/books/BooksRecords';
import { monthEndOf, previousMonthEnd } from '../src/features/books/BooksRecordsC';
import { CurrencyProvider } from '../src/money/CurrencyContext';

const ENDPOINT: ApiEndpoint = { url: 'http://api.test', bearer: 'dev' };
const LOC = '018f3a1e-0000-7000-8000-00000000aaaa';
const ROOT = '018f3a1e-0000-7000-8000-00000000a000';
const SUPPLIER = '018f3a1e-0000-7000-8000-0000000005a0';
const INV = '018f3a1e-0000-7000-8000-0000000006b1';
const LC = '018f3a1e-0000-7000-8000-0000000006c1';
const ACC_EXP = '018f3a1e-0000-7000-8000-0000000001e1';
const ACC_ACCR = '018f3a1e-0000-7000-8000-0000000001e2';
const ACC_BANK = '018f3a1e-0000-7000-8000-0000000001e3';
const ASSET = '018f3a1e-0000-7000-8000-0000000008a1';

type Reply = { readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly message: string };
type Answer = Reply | ((input: unknown) => Reply);
interface Call { readonly path: string; readonly input: Record<string, unknown> }

function router(answers: Readonly<Record<string, Answer>>, calls: Call[]): ApiFetch {
  return (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace('/trpc/', '');
    const raw = init.method === 'POST' ? String(init.body) : (u.searchParams.get('input') ?? '{"json":null}');
    const input = (JSON.parse(raw) as { json: Record<string, unknown> }).json ?? {};
    calls.push({ path, input });
    const given = answers[path];
    const answer: Reply | undefined = typeof given === 'function' ? given(input) : given;
    if (answer === undefined) return Promise.reject(new Error(`no answer for ${path}`));
    if (!answer.ok) {
      const message = answer.message;
      return Promise.resolve({
        ok: false, status: 412,
        json: () => Promise.resolve({ error: { json: { message, data: { code: 'PRECONDITION_FAILED' } } } }),
      });
    }
    const json = answer.json;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ result: { data: { json } } }) });
  };
}

function holding(codes: readonly string[]): PermissionsState {
  return {
    status: 'live', asOfMs: 0,
    snapshot: { userId: 'u1', grants: codes.map((code) => ({ code, locationId: LOC })), codes: [...codes], locationIds: [LOC] },
  };
}

const RECORDER = ['gl.view', 'books.record'];
const ACCOUNTANT = ['gl.view', 'books.record', 'books.policy.confirm', 'books.settings.manage', 'books.journal.post'];

function renderRecords(answers: Readonly<Record<string, Answer>>, codes: readonly string[] = ACCOUNTANT) {
  const calls: Call[] = [];
  const apiOptions: ApiCallOptions = { endpoint: ENDPOINT, fetchFn: router(answers, calls) };
  render(
    <CurrencyProvider spec={DEV_PLACEHOLDER_CURRENCY}>
      <BooksRecords apiOptions={apiOptions} permissions={holding(codes)} />
    </CurrencyProvider>,
  );
  return calls;
}

async function open(title: string): Promise<HTMLElement> {
  const head = await screen.findByRole('button', { name: new RegExp(`^${title}`) });
  fireEvent.click(head);
  return head.closest('section') as HTMLElement;
}

const posted = { status: 'posted', journalEntryId: '018f3a1e-0000-7000-8000-0000000009a0', errorCode: null, detail: null };

afterEach(cleanup);

describe('date helpers', () => {
  it('month ends, leap years included, and the month end before a date', () => {
    expect(monthEndOf('2028-02-10')).toBe('2028-02-29');
    expect(monthEndOf('2027-02-10')).toBe('2027-02-28');
    expect(previousMonthEnd('2027-03-15')).toBe('2027-02-28');
    expect(previousMonthEnd('2027-01-05')).toBe('2026-12-31');
  });
});

describe("rule 1 — the accountant's own entries need books.journal.post", () => {
  it('without it: no manual journal, no write-down, and no income-tax charge form', async () => {
    renderRecords({
      'books.incomeTaxState': { ok: true, json: { fiscalYear: { code: 'FY27', startsOn: '2026-08-01', endsOn: '2027-07-31' }, chargeToDateMinor: '0', paidMinor: '0', lastAsAt: null, rootLocationId: ROOT } },
    }, RECORDER);
    expect(await screen.findByRole('button', { name: /^Supplier payment/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Manual journal/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Stock write-down/ })).toBeNull();
    const panel = await open('Income tax');
    await within(panel).findByText(/this system holds no tax rate/);
    expect(within(panel).queryByRole('form', { name: 'Income-tax charge' })).toBeNull();
    expect(within(panel).getByRole('form', { name: /Pay income tax for FY27/ })).toBeTruthy();
  });

  it('with it: both are offered', async () => {
    renderRecords({});
    expect(await screen.findByRole('button', { name: /^Manual journal/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Stock write-down/ })).toBeTruthy();
  });
});

const PAY_DRAFT = {
  suppliers: [{ id: SUPPLIER, name: 'GHACEM', openMinor: '150000' }],
  invoices: [{ id: INV, invoiceRef: 'GH-1', invoiceDate: '2026-08-22', dueDate: '2026-09-21', locationId: LOC, totalMinor: '150000', outstandingMinor: '150000' }],
  landedCosts: [{ id: LC, kind: 'FREIGHT', payee: 'Haulier', reference: 'H-1', incurredOn: '2026-08-21', locationId: LOC, amountMinor: '20000', outstandingMinor: '20000' }],
  rootLocationId: ROOT,
};

describe('rule 2 — a supplier payment is the sum of what is set against each bill', () => {
  it('sends the allocations and no amount; paying beyond what is owed is not offered', async () => {
    const calls = renderRecords({
      'books.supplierPaymentDraft': { ok: true, json: PAY_DRAFT },
      'books.recordSupplierPayment': { ok: true, json: { paymentId: '018f3a1e-0000-7000-8000-0000000009d0', amountMinor: '120000', posting: posted } },
    });
    const panel = await open('Supplier payment');
    fireEvent.change(await within(panel).findByLabelText('Supplier'), { target: { value: SUPPLIER } });
    const invoiceField = await within(panel).findByLabelText('Pay on GH-1');
    fireEvent.change(within(panel).getByLabelText('Reference'), { target: { value: 'TRF-9' } });
    const button = within(panel).getByRole('button', { name: 'Record the payment' });

    fireEvent.change(invoiceField, { target: { value: '1500.01' } });
    expect(within(panel).getByText(/more than that bill still owes/)).toBeTruthy();
    expect((button as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(invoiceField, { target: { value: '1000' } });
    fireEvent.change(within(panel).getByLabelText(/Pay on freight/), { target: { value: '200' } });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.path === 'books.recordSupplierPayment')).toBe(true));
    const sent = calls.find((c) => c.path === 'books.recordSupplierPayment')!.input;
    expect(sent).toMatchObject({
      supplierId: SUPPLIER, locationId: ROOT, reference: 'TRF-9', paidFrom: 'BANK',
      allocations: [{ invoiceId: INV, amountMinor: '100000' }, { landedCostId: LC, amountMinor: '20000' }],
    });
    expect('amountMinor' in sent).toBe(false);
  });
});

describe('rule 3 — a depreciation run sends back the total it showed', () => {
  it('through a month end, with the figure the person saw', async () => {
    const calls = renderRecords({
      'books.assetRegister': {
        ok: true,
        json: {
          classes: [{ id: '018f3a1e-0000-7000-8000-0000000008c1', code: 'VEH', name: 'Vehicles', costAccountId: ACC_EXP, accumulatedAccountId: ACC_ACCR, expenseAccountId: ACC_EXP, usefulLifeMonths: 60 }],
          assets: [{
            id: ASSET, classId: '018f3a1e-0000-7000-8000-0000000008c1', tag: 'VAN-01', name: 'Van', locationId: LOC, acquiredOn: '2026-08-15',
            availableOn: '2026-08-15', costMinor: '12000000', residualMinor: '0', usefulLifeMonths: 60, accumulatedMinor: '0',
            carryingMinor: '12000000', disposedOn: null, posting: 'posted',
          }],
          accounts: [], locations: [{ id: LOC, name: 'Outlet' }], lastRunThrough: null, rootLocationId: ROOT,
        },
      },
      'books.depreciationPreview': (input) => ({
        ok: true,
        json: {
          throughDate: (input as { throughDate: string }).throughDate, lastRunThrough: null,
          lines: [{ assetId: ASSET, tag: 'VAN-01', name: 'Van', amountMinor: '200000' }], totalMinor: '200000',
        },
      }),
      'books.runDepreciation': { ok: true, json: { runId: '018f3a1e-0000-7000-8000-0000000009e0', totalMinor: '200000', assets: 1, posting: posted } },
    });
    const panel = await open('Fixed assets');
    fireEvent.change(await within(panel).findByLabelText('Through'), { target: { value: '2026-09' } });
    await within(panel).findByText(/through 2026-09-30/);
    fireEvent.click(within(panel).getByRole('button', { name: 'Charge it' }));
    await waitFor(() => expect(calls.some((c) => c.path === 'books.runDepreciation')).toBe(true));
    expect(calls.find((c) => c.path === 'books.runDepreciation')!.input).toMatchObject({ throughDate: '2026-09-30', expectedTotalMinor: '200000' });
    expect(await within(panel).findByText(/posted to the ledger/)).toBeTruthy();
  });
});

describe('rule 4 — a manual journal balances before it can be posted', () => {
  it('shows the difference, then posts the lines as typed', async () => {
    const calls = renderRecords({
      'books.manualJournals': {
        ok: true,
        json: {
          journals: [],
          accounts: [
            { id: ACC_EXP, code: '6100', name: 'Bank charges', type: 'EXPENSE', control: null },
            { id: ACC_ACCR, code: '2160', name: 'Accruals', type: 'LIABILITY', control: null },
            { id: ACC_BANK, code: '1200', name: 'Bank', type: 'ASSET', control: 'BANK' },
          ],
          locations: [{ id: ROOT, name: 'Head office' }],
          rootLocationId: ROOT,
        },
      },
      'books.postManualJournal': { ok: true, json: { journalId: '018f3a1e-0000-7000-8000-0000000009f0', totalMinor: '4500', posting: posted } },
    });
    const panel = await open('Manual journal');
    const first = await within(panel).findByLabelText('Line 1 account');
    // A control account is never offered.
    expect(within(first).queryByText(/1200 Bank/)).toBeNull();
    fireEvent.change(first, { target: { value: ACC_EXP } });
    fireEvent.change(within(panel).getByLabelText('Line 2 account'), { target: { value: ACC_ACCR } });
    fireEvent.change(within(panel).getByLabelText('Reference'), { target: { value: 'JV-1' } });
    fireEvent.change(within(panel).getByLabelText('Why'), { target: { value: 'Accrue charges' } });
    fireEvent.change(within(panel).getByLabelText('Line 1 debit'), { target: { value: '45' } });
    fireEvent.change(within(panel).getByLabelText('Line 2 credit'), { target: { value: '40' } });
    const button = within(panel).getByRole('button', { name: 'Post the journal' }) as HTMLButtonElement;
    expect(within(panel).getByText(/balances at every location/)).toBeTruthy();
    expect(button.disabled).toBe(true);
    fireEvent.change(within(panel).getByLabelText('Line 2 credit'), { target: { value: '45' } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.path === 'books.postManualJournal')).toBe(true));
    expect(calls.find((c) => c.path === 'books.postManualJournal')!.input).toMatchObject({
      reference: 'JV-1', reason: 'Accrue charges',
      lines: [
        { accountId: ACC_EXP, locationId: ROOT, debitMinor: '4500', creditMinor: '0' },
        { accountId: ACC_ACCR, locationId: ROOT, debitMinor: '0', creditMinor: '4500' },
      ],
    });
  });
});

describe("rule 5 — a loan's schedule repays what was borrowed", () => {
  it('the record button waits until the instalments agree', async () => {
    renderRecords({ 'books.loans': { ok: true, json: { asAt: '2026-12-14', loans: [], rootLocationId: ROOT } } });
    const panel = await open('Loans');
    const form = await within(panel).findByRole('form', { name: 'New loan' });
    fireEvent.change(within(form).getByLabelText('Lender'), { target: { value: 'Bono Rural Bank' } });
    fireEvent.change(within(form).getByLabelText('Agreement reference'), { target: { value: 'LN-1' } });
    fireEvent.change(within(form).getByLabelText('Amount borrowed'), { target: { value: '1000' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add an instalment' }));
    fireEvent.change(within(form).getByLabelText('Instalment 1 due'), { target: { value: '2027-01-31' } });
    fireEvent.change(within(form).getByLabelText('Instalment 1 principal'), { target: { value: '900' } });
    const button = within(form).getByRole('button', { name: 'Record the loan' }) as HTMLButtonElement;
    expect(within(form).getByText(/The instalments repay/)).toBeTruthy();
    expect(button.disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText('Instalment 1 principal'), { target: { value: '1000' } });
    expect(button.disabled).toBe(false);
  });
});

describe('rule 6 — a dividend declaration moves no money', () => {
  it('sends no paid-from', async () => {
    const calls = renderRecords({
      'books.equityEvents': { ok: true, json: { events: [], dividendsOwedMinor: '0', rootLocationId: ROOT } },
      'books.recordEquityEvent': { ok: true, json: { eventId: '018f3a1e-0000-7000-8000-0000000009b0', kind: 'DIVIDEND_DECLARED', amountMinor: '30000', posting: posted } },
    });
    const panel = await open('Capital and dividends');
    const form = await within(panel).findByRole('form', { name: 'Capital or dividend' });
    fireEvent.change(within(form).getByLabelText('What happened'), { target: { value: 'DIVIDEND_DECLARED' } });
    expect(within(form).queryByLabelText('Paid from')).toBeNull();
    fireEvent.change(within(form).getByLabelText('Amount'), { target: { value: '300' } });
    fireEvent.change(within(form).getByLabelText('Reference'), { target: { value: 'BR-7' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Record it' }));
    await waitFor(() => expect(calls.some((c) => c.path === 'books.recordEquityEvent')).toBe(true));
    const sent = calls.find((c) => c.path === 'books.recordEquityEvent')!.input;
    expect(sent).toMatchObject({ kind: 'DIVIDEND_DECLARED', amountMinor: '30000', reference: 'BR-7', locationId: ROOT });
    expect('paidFrom' in sent).toBe(false);
  });
});
