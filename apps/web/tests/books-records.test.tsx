// @vitest-environment jsdom
/**
 * ACCOUNTING RECORDS (Books → Records) — tested for its rules, not its looks.
 *
 *  1. Each control is offered only to the person who holds it; recording
 *     needs books.record, confirming needs books.policy.confirm.
 *  2. The opening position is NEVER forced to balance: the record button
 *     stays off until the retained earnings typed agree, and the difference
 *     is shown in words.
 *  3. A pre-filled document sends only what a person supplied: the invoice
 *     total from its receipts, the due date from the supplier's terms, no
 *     tax lines unless the invoice's tax differs; a payroll payment carries
 *     no amount at all.
 *  4. A figure the person was SHOWN goes back with the write (the tax net,
 *     the chart fingerprint) so the server can refuse when the ledger moved.
 *  5. The accountant's gate is visible: unconfirmed rates say so, and offer
 *     nothing to run.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ApiCallOptions, ApiEndpoint, ApiFetch } from '../src/data/api/client';
import type { PermissionsState } from '../src/data/api/session';
import { DEV_PLACEHOLDER_CURRENCY } from '../src/data/seed';
import { addDays, bandNames, bpToPercent, BooksRecords, percentToBp } from '../src/features/books/BooksRecords';
import { CurrencyProvider } from '../src/money/CurrencyContext';

const ENDPOINT: ApiEndpoint = { url: 'http://api.test', bearer: 'dev' };
const LOC = '018f3a1e-0000-7000-8000-00000000aaaa';
const ROOT = '018f3a1e-0000-7000-8000-00000000a000';
const ACC_PPE = '018f3a1e-0000-7000-8000-0000000001a0';
const SUPPLIER = '018f3a1e-0000-7000-8000-0000000005a0';
const R1 = '018f3a1e-0000-7000-8000-0000000006a1';
const R2 = '018f3a1e-0000-7000-8000-0000000006a2';
const PERIOD = '018f3a1e-0000-7000-8000-0000000007a0';
const FP = 'ab'.repeat(32);

type Reply = { readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly message: string };
type Answer = Reply | ((input: unknown) => Reply);

interface Call {
  readonly path: string;
  readonly input: Record<string, unknown>;
}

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
        ok: false,
        status: 412,
        json: () => Promise.resolve({ error: { json: { message, data: { code: 'PRECONDITION_FAILED' } } } }),
      });
    }
    const json = answer.json;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ result: { data: { json } } }) });
  };
}

function holding(codes: readonly string[]): PermissionsState {
  return {
    status: 'live',
    asOfMs: 0,
    snapshot: { userId: 'u1', grants: codes.map((code) => ({ code, locationId: LOC })), codes: [...codes], locationIds: [LOC] },
  };
}

const ACCOUNTS = ['gl.view', 'books.record', 'books.policy.confirm', 'books.settings.manage'];

function renderRecords(answers: Readonly<Record<string, Answer>>, codes: readonly string[] = ACCOUNTS) {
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
  const head = await screen.findByRole('button', { name: new RegExp(title) });
  fireEvent.click(head);
  return head.closest('section') as HTMLElement;
}

const posted = { status: 'posted', journalEntryId: '018f3a1e-0000-7000-8000-0000000009a0', errorCode: null, detail: null };

afterEach(cleanup);

describe('the helpers do exact arithmetic', () => {
  it('percent → basis points without a float, and back', () => {
    expect(percentToBp('2.5')).toBe(250);
    expect(percentToBp('0.01')).toBe(1);
    expect(percentToBp('100')).toBe(10_000);
    expect(percentToBp('100.01')).toBeNull();
    expect(percentToBp('2.555')).toBeNull();
    expect(percentToBp('-1')).toBeNull();
    expect(bpToPercent(250)).toBe('2.5');
    expect(bpToPercent(1)).toBe('0.01');
    expect(bpToPercent(5000)).toBe('50');
  });

  it('names one band per rate: not yet due, each edge, and the tail', () => {
    expect(bandNames([30, 60])).toEqual(['Not yet due', '1–30 days overdue', '31–60 days overdue', 'Over 60 days overdue']);
  });

  it('adds days across a month and a year end, whatever the timezone', () => {
    expect(addDays('2026-12-14', 30)).toBe('2027-01-13');
    expect(addDays('2027-02-27', 2)).toBe('2027-03-01');
  });
});

describe('rule 1 — controls follow what the person holds', () => {
  it('without books.record, only the chart and the policy are offered — and no confirm button', async () => {
    renderRecords({}, ['gl.view']);
    expect(await screen.findByRole('button', { name: /Chart of accounts/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Accounting policy/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Opening position/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Supplier invoice/ })).toBeNull();
    expect(screen.getByText(/needs the books-recording permission/i)).toBeTruthy();
  });

  it('a proposed policy is confirmable only with books.policy.confirm', async () => {
    const answers = {
      'books.policy': {
        ok: true as const,
        json: {
          policy: {
            id: '018f3a1e-0000-7000-8000-00000000b001', costingMethod: 'WEIGHTED_AVERAGE', landedCostAllocation: null,
            creditLoss: null, setBy: 'u1', note: null, confirmedBy: null, confirmedAt: null, createdAt: '2026-12-01T00:00:00Z',
          },
          costingInForce: false, landedCostsInForce: false, allowanceInForce: false, defaultBandDays: [30, 60, 90],
        },
      },
    };
    renderRecords(answers, ['gl.view', 'books.settings.manage']);
    const panel = await open('Accounting policy');
    expect(await within(panel).findByText(/not in force until the accountant confirms/i)).toBeTruthy();
    expect(within(panel).queryByRole('button', { name: /Confirm this policy/ })).toBeNull();
    cleanup();

    const calls = renderRecords(answers, ['gl.view', 'books.policy.confirm']);
    const again = await open('Accounting policy');
    fireEvent.click(await within(again).findByRole('button', { name: /Confirm this policy/ }));
    await waitFor(() => expect(calls.some((c) => c.path === 'books.confirmPolicy')).toBe(true));
    expect(calls.find((c) => c.path === 'books.confirmPolicy')!.input['policyId']).toBe('018f3a1e-0000-7000-8000-00000000b001');
  });
});

describe('rule 2 — the opening position is never forced', () => {
  const DRAFT = {
    recorded: null,
    rootLocationId: ROOT,
    stock: [{ locationId: ROOT, productCategoryId: '018f3a1e-0000-7000-8000-0000000002a0', valueMinor: '500000' }],
    uncostedStockLines: 0,
    cash: [{ locationId: ROOT, accountId: '018f3a1e-0000-7000-8000-0000000003a0', kind: 'BANK', balanceMinor: '200000' }],
    derivedNetMinor: '700000',
    accounts: [{ id: ACC_PPE, code: '1600', name: 'Property and equipment', accountType: 'ASSET' }],
  };

  it('shows the difference, keeps the button off, and records only when it agrees', async () => {
    const calls = renderRecords({
      'books.openingDraft': { ok: true, json: DRAFT },
      'books.recordOpeningBalance': { ok: true, json: { openingId: '018f3a1e-0000-7000-8000-0000000004a0', netAssetsMinor: '1000000', posting: posted } },
    });
    const panel = await open('Opening position');
    await within(panel).findByText(/Stock, from the opening count/);

    fireEvent.click(within(panel).getByRole('button', { name: 'Add a line' }));
    fireEvent.change(within(panel).getByLabelText('Account'), { target: { value: ACC_PPE } });
    fireEvent.change(within(panel).getByLabelText('Amount'), { target: { value: '3000' } });
    fireEvent.change(within(panel).getByLabelText('Stated capital'), { target: { value: '8000' } });
    const re = within(panel).getAllByRole('textbox').at(-1)!;
    fireEvent.change(re, { target: { value: '1500' } });

    // 7000 + 3000 − 8000 = 2000 implied; 1500 typed → 500 short, shown, never filled in.
    expect(await within(panel).findByText(/does not agree/i)).toBeTruthy();
    const record = within(panel).getByRole('button', { name: /Record the opening position/ }) as HTMLButtonElement;
    expect(record.disabled).toBe(true);
    expect(calls.some((c) => c.path === 'books.recordOpeningBalance')).toBe(false);

    fireEvent.change(re, { target: { value: '2000' } });
    expect(await within(panel).findByText('It agrees.')).toBeTruthy();
    expect(record.disabled).toBe(false);
    fireEvent.click(record);
    await waitFor(() => expect(calls.some((c) => c.path === 'books.recordOpeningBalance')).toBe(true));
    const sent = calls.find((c) => c.path === 'books.recordOpeningBalance')!.input;
    expect(sent['statedCapitalMinor']).toBe('800000');
    expect(sent['retainedEarningsMinor']).toBe('200000');
    expect(sent['typed']).toEqual([{ accountId: ACC_PPE, locationId: ROOT, side: 'DEBIT', amountMinor: '300000' }]);
  });

  it('an accumulated loss is sent negative', async () => {
    const calls = renderRecords({
      'books.openingDraft': { ok: true, json: { ...DRAFT, derivedNetMinor: '100000' } },
      'books.recordOpeningBalance': { ok: true, json: { openingId: '018f3a1e-0000-7000-8000-0000000004a1', netAssetsMinor: '100000', posting: posted } },
    });
    const panel = await open('Opening position');
    await within(panel).findByText(/Stock, from the opening count/);
    fireEvent.change(within(panel).getByLabelText('Stated capital'), { target: { value: '1500' } });
    fireEvent.change(within(panel).getByLabelText('Profit or loss'), { target: { value: 'LOSS' } });
    fireEvent.change(within(panel).getAllByRole('textbox').at(-1)!, { target: { value: '500' } });
    fireEvent.click(await within(panel).findByRole('button', { name: /Record the opening position/ }));
    await waitFor(() => expect(calls.some((c) => c.path === 'books.recordOpeningBalance')).toBe(true));
    expect(calls.find((c) => c.path === 'books.recordOpeningBalance')!.input['retainedEarningsMinor']).toBe('-50000');
  });

  it('carries customer and supplier balances one by one, and counts them in what must agree (0043)', async () => {
    const CUST = '018f3a1e-0000-7000-8000-0000000005a0';
    const SUPP = '018f3a1e-0000-7000-8000-0000000005b0';
    const calls = renderRecords({
      'books.openingDraft': {
        ok: true,
        json: {
          ...DRAFT,
          locations: [{ id: ROOT, code: 'ROOT', name: 'Head office' }],
          customers: [{ id: CUST, code: 'C-1', name: 'Kofi Builders' }],
          suppliers: [{ id: SUPP, code: 'GHACEM', name: 'Ghacem' }],
        },
      },
      'books.recordOpeningBalance': { ok: true, json: { openingId: '018f3a1e-0000-7000-8000-0000000004a2', netAssetsMinor: '700000', posting: posted } },
    });
    const panel = await open('Opening position');
    await within(panel).findByText('What customers owed');

    fireEvent.click(within(panel).getByRole('button', { name: 'Add a customer balance' }));
    fireEvent.change(within(panel).getByLabelText('Customer'), { target: { value: CUST } });
    fireEvent.change(within(panel).getByLabelText('Amount owed'), { target: { value: '2500' } });
    fireEvent.change(within(panel).getByLabelText('Was due'), { target: { value: '2026-06-30' } });

    fireEvent.click(within(panel).getByRole('button', { name: 'Add a supplier balance' }));
    fireEvent.change(within(panel).getByLabelText('Supplier'), { target: { value: SUPP } });
    fireEvent.change(within(panel).getByLabelText('Their invoice number'), { target: { value: 'GH-0091' } });
    fireEvent.change(within(panel).getByLabelText('Dated'), { target: { value: '2026-06-01' } });
    fireEvent.change(within(panel).getByLabelText('Due'), { target: { value: '2026-07-01' } });
    fireEvent.change(within(panel).getByLabelText('Amount owed to the supplier'), { target: { value: '1000' } });

    fireEvent.change(within(panel).getByLabelText('Stated capital'), { target: { value: '8000' } });
    const re = within(panel).getAllByRole('textbox').at(-1)!;
    // Without the parties: 7000 − 8000 = −1000. With them: + 2500 − 1000 → 500.
    fireEvent.change(re, { target: { value: '500' } });
    expect(await within(panel).findByText('It agrees.')).toBeTruthy();

    const record = within(panel).getByRole('button', { name: /Record the opening position/ }) as HTMLButtonElement;
    expect(record.disabled).toBe(false);
    fireEvent.click(record);
    await waitFor(() => expect(calls.some((c) => c.path === 'books.recordOpeningBalance')).toBe(true));
    const sent = calls.find((c) => c.path === 'books.recordOpeningBalance')!.input;
    // The debt sits at head office unless the person moves it.
    expect(sent['receivables']).toEqual([{ customerId: CUST, locationId: ROOT, dueDate: '2026-06-30', amountMinor: '250000' }]);
    expect(sent['payables']).toEqual([{
      supplierId: SUPP, locationId: ROOT, invoiceRef: 'GH-0091', invoiceDate: '2026-06-01', dueDate: '2026-07-01', amountMinor: '100000',
    }]);
    expect(sent['retainedEarningsMinor']).toBe('50000');
  });

  it('a supplier line missing its invoice number keeps the button off', async () => {
    renderRecords({
      'books.openingDraft': {
        ok: true,
        json: { ...DRAFT, locations: [], customers: [], suppliers: [{ id: '018f3a1e-0000-7000-8000-0000000005b0', code: 'G', name: 'G' }] },
      },
    });
    const panel = await open('Opening position');
    await within(panel).findByText('What was owed to suppliers');
    // No customer has a credit account: nothing to add there.
    expect((within(panel).getByRole('button', { name: 'Add a customer balance' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(panel).getByRole('button', { name: 'Add a supplier balance' }));
    fireEvent.change(within(panel).getByLabelText('Supplier'), { target: { value: '018f3a1e-0000-7000-8000-0000000005b0' } });
    fireEvent.change(within(panel).getByLabelText('Amount owed to the supplier'), { target: { value: '100' } });
    fireEvent.change(within(panel).getByLabelText('Stated capital'), { target: { value: '6900' } });
    fireEvent.change(within(panel).getAllByRole('textbox').at(-1)!, { target: { value: '0' } });
    expect(await within(panel).findByText('It agrees.')).toBeTruthy();
    expect((within(panel).getByRole('button', { name: /Record the opening position/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('uncosted opening stock is named and blocks recording', async () => {
    renderRecords({ 'books.openingDraft': { ok: true, json: { ...DRAFT, uncostedStockLines: 3 } } });
    const panel = await open('Opening position');
    expect(await within(panel).findByText(/3 opening stock line\(s\) have no unit cost/)).toBeTruthy();
    expect((within(panel).getByRole('button', { name: /Record the opening position/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('rule 3 — pre-filled documents send only what a person supplied', () => {
  it('a supplier invoice is pre-filled from its receipts, due on the supplier\'s terms, with no tax lines', async () => {
    const calls = renderRecords({
      'books.supplierInvoiceDraft': (input) =>
        (input as { supplierId?: string }).supplierId === undefined
          ? { ok: true, json: { taxCodes: [], suppliers: [{ id: SUPPLIER, code: 'S1', name: 'Cement Co', paymentTermsDays: 30, uninvoicedReceipts: 2 }], supplier: null, receipts: [] } }
          : {
              ok: true,
              json: {
                taxCodes: [{ code: 'T.STD', name: 'Standard rate', inputDeductible: true }],
                suppliers: [],
                supplier: { id: SUPPLIER, code: 'S1', name: 'Cement Co', paymentTermsDays: 30 },
                receipts: [
                  { id: R1, locationId: LOC, businessDate: '2026-12-01', supplierInvoiceRef: null, netMinor: '100000', taxMinor: '0', grniMinor: '100000' },
                  { id: R2, locationId: LOC, businessDate: '2026-12-02', supplierInvoiceRef: 'DN-7', netMinor: '50000', taxMinor: '0', grniMinor: '50000' },
                ],
              },
            },
      'books.recordSupplierInvoice': { ok: true, json: { invoiceId: '018f3a1e-0000-7000-8000-0000000008a0', dueDate: '2027-01-13', totalMinor: '150000', receiptsMinor: '150000', posting: posted } },
    });
    const panel = await open('Supplier invoice');
    fireEvent.change(await within(panel).findByLabelText('Supplier'), { target: { value: SUPPLIER } });
    const total = (await within(panel).findByLabelText('Invoice total')) as HTMLInputElement;
    expect(total.value).toBe('1500.00');
    fireEvent.change(within(panel).getByLabelText('Invoice date'), { target: { value: '2026-12-14' } });
    expect(within(panel).getByText(/Due 2027-01-13 — 30 days/)).toBeTruthy();
    fireEvent.change(within(panel).getByLabelText('Invoice number'), { target: { value: 'INV-55' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Record the invoice' }));
    expect(await within(panel).findByText(/Recorded and posted/)).toBeTruthy();
    const sent = calls.find((c) => c.path === 'books.recordSupplierInvoice')!.input;
    expect(sent).toMatchObject({ supplierId: SUPPLIER, invoiceRef: 'INV-55', invoiceDate: '2026-12-14', totalMinor: '150000', receiptIds: [R1, R2], locationId: LOC });
    expect('taxes' in sent).toBe(false); // omitted = as the receipts recorded it, never a reversal
    expect('dueDate' in sent).toBe(false); // the server derives it from the terms
  });

  it('stock received without a supplier is offered unticked, billed only when ticked, and never before it has a value', async () => {
    const M1 = '018f3a1e-0000-7000-8000-0000000006b1';
    const M2 = '018f3a1e-0000-7000-8000-0000000006b2';
    const PROD = '018f3a1e-0000-7000-8000-0000000006c0';
    const calls = renderRecords({
      'books.supplierInvoiceDraft': (input) =>
        (input as { supplierId?: string }).supplierId === undefined
          ? {
              ok: true,
              json: {
                taxCodes: [], supplier: null, receipts: [], directReceipts: 2, unbilledDirectReceipts: [],
                suppliers: [{ id: SUPPLIER, code: 'S1', name: 'Cement Co', paymentTermsDays: 30, uninvoicedReceipts: 1 }],
              },
            }
          : {
              ok: true,
              json: {
                taxCodes: [], suppliers: [], directReceipts: 0,
                supplier: { id: SUPPLIER, code: 'S1', name: 'Cement Co', paymentTermsDays: 30 },
                receipts: [
                  { id: R1, locationId: LOC, businessDate: '2026-12-01', supplierInvoiceRef: null, netMinor: '100000', taxMinor: '0', grniMinor: '100000' },
                ],
                unbilledDirectReceipts: [
                  { id: M1, locationId: LOC, productId: PROD, productName: 'Cement 50kg', businessDate: '2026-12-03', qty: '5000', qtyScale: 3, grniMinor: '10500' },
                  { id: M2, locationId: LOC, productId: PROD, productName: 'Cement 50kg', businessDate: '2026-12-04', qty: '2000', qtyScale: 3, grniMinor: null },
                ],
              },
            },
      'books.recordSupplierInvoice': { ok: true, json: { invoiceId: '018f3a1e-0000-7000-8000-0000000008a1', dueDate: '2027-01-13', totalMinor: '110500', receiptsMinor: '110500', posting: posted } },
    });
    const panel = await open('Supplier invoice');
    expect(await within(panel).findByText(/2 receipt\(s\) were recorded on the stock ledger without a supplier/)).toBeTruthy();
    fireEvent.change(within(panel).getByLabelText('Supplier'), { target: { value: SUPPLIER } });
    const total = (await within(panel).findByLabelText('Invoice total')) as HTMLInputElement;
    expect(total.value).toBe('1000.00'); // the direct receipts start unticked
    const valued = within(panel).getByLabelText(/2026-12-03 · Cement 50kg × 5/) as HTMLInputElement;
    const unvalued = within(panel).getByLabelText(/2026-12-04 · Cement 50kg × 2/) as HTMLInputElement;
    expect(valued.checked).toBe(false);
    expect(unvalued.disabled).toBe(true);
    expect(within(panel).getByText(/no cost yet/)).toBeTruthy();
    fireEvent.click(valued);
    expect(total.value).toBe('1105.00');
    fireEvent.change(within(panel).getByLabelText('Invoice number'), { target: { value: 'INV-56' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Record the invoice' }));
    expect(await within(panel).findByText(/Recorded and posted/)).toBeTruthy();
    const sent = calls.find((c) => c.path === 'books.recordSupplierInvoice')!.input;
    expect(sent).toMatchObject({ receiptIds: [R1], movementIds: [M1], totalMinor: '110500', locationId: LOC });
  });

  it('a supplier with only direct receipts to bill still gets the form', async () => {
    const M1 = '018f3a1e-0000-7000-8000-0000000006b1';
    renderRecords({
      'books.supplierInvoiceDraft': (input) =>
        (input as { supplierId?: string }).supplierId === undefined
          ? { ok: true, json: { taxCodes: [], supplier: null, receipts: [], directReceipts: 1, suppliers: [{ id: SUPPLIER, code: 'S1', name: 'Cement Co', paymentTermsDays: 30, uninvoicedReceipts: 0 }] } }
          : {
              ok: true,
              json: {
                taxCodes: [], suppliers: [], receipts: [],
                supplier: { id: SUPPLIER, code: 'S1', name: 'Cement Co', paymentTermsDays: 30 },
                unbilledDirectReceipts: [
                  { id: M1, locationId: LOC, productId: 'p', productName: 'Rebar 12mm', businessDate: '2026-12-03', qty: '4', qtyScale: 0, grniMinor: '8000' },
                ],
              },
            },
    });
    const panel = await open('Supplier invoice');
    fireEvent.change(await within(panel).findByLabelText('Supplier'), { target: { value: SUPPLIER } });
    expect(await within(panel).findByText('Received without a supplier')).toBeTruthy();
    // Nothing ticked yet, so nothing to record.
    expect((within(panel).getByRole('button', { name: 'Record the invoice' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a payroll payment carries the period and the liability — never an amount', async () => {
    const calls = renderRecords({
      'books.payrollOwed': {
        ok: true,
        json: {
          rootLocationId: ROOT,
          periods: [{
            id: PERIOD, code: '2026-11', startsOn: '2026-11-01', endsOn: '2026-11-30', status: 'posted',
            liabilities: [
              { liability: 'NET_PAY', owedMinor: '420000', payment: null },
              { liability: 'EMPLOYEE_TAX', owedMinor: '0', payment: null },
            ],
          }],
        },
      },
      'books.recordPayrollPayment': { ok: true, json: { paymentId: '018f3a1e-0000-7000-8000-0000000009b0', amountMinor: '420000', posting: posted } },
    });
    const panel = await open('Payroll payments');
    expect(await within(panel).findByText(/Nothing here calculates a deduction/)).toBeTruthy();
    expect(within(panel).queryByText('Employee income tax')).toBeNull(); // nothing owed, nothing to pay
    fireEvent.click(within(panel).getByRole('button', { name: 'Record payment' }));
    fireEvent.change(within(panel).getByLabelText('Reference'), { target: { value: 'BT-0091' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Record the payment' }));
    await waitFor(() => expect(calls.some((c) => c.path === 'books.recordPayrollPayment')).toBe(true));
    const sent = calls.find((c) => c.path === 'books.recordPayrollPayment')!.input;
    expect(sent).toMatchObject({ payPeriodId: PERIOD, liability: 'NET_PAY', paidFrom: 'BANK', reference: 'BT-0091', locationId: ROOT });
    expect(Object.keys(sent).some((k) => /amount|minor/i.test(k))).toBe(false);
  });
});

describe('rule 4 — a figure shown goes back, so a moved ledger is refused', () => {
  const PROPOSAL = {
    rootLocationId: ROOT, throughDate: '2026-12-14', lastThroughDate: null,
    outputMinor: '90000', inputMinor: '20000', netMinor: '70000', parts: [],
  };

  it('the tax settlement sends the net it showed; a refusal is shown and the proposal reloads', async () => {
    const calls = renderRecords({
      'books.taxProposal': { ok: true, json: PROPOSAL },
      'books.recordTaxSettlement': { ok: false, message: 'LEDGER_MOVED: the net payable is now 75000, not the 70000 you were shown — review it again' },
    });
    const panel = await open('Sales tax settlement');
    await within(panel).findByText('Net payable');
    fireEvent.change(within(panel).getByLabelText('Reference'), { target: { value: 'GRA-77' } });
    const before = calls.filter((c) => c.path === 'books.taxProposal').length;
    fireEvent.click(within(panel).getByRole('button', { name: 'Record the payment' }));
    expect(await within(panel).findByText(/LEDGER_MOVED/)).toBeTruthy();
    const sent = calls.find((c) => c.path === 'books.recordTaxSettlement')!.input;
    expect(sent).toMatchObject({ expectedNetMinor: '70000', locationId: ROOT, reference: 'GRA-77' });
    expect('filedMinor' in sent).toBe(false);
    await waitFor(() => expect(calls.filter((c) => c.path === 'books.taxProposal').length).toBeGreaterThan(before));
  });

  it('a different filed amount is sent only when the person says the return differed', async () => {
    const calls = renderRecords({
      'books.taxProposal': { ok: true, json: PROPOSAL },
      'books.recordTaxSettlement': { ok: true, json: { settlementId: '018f3a1e-0000-7000-8000-0000000009c0', proposedNetMinor: '70000', paidMinor: '70100', differenceMinor: '100', posting: posted } },
    });
    const panel = await open('Sales tax settlement');
    await within(panel).findByText('Net payable');
    fireEvent.click(within(panel).getByLabelText(/The return filed a different amount/));
    fireEvent.change(within(panel).getByLabelText('Amount filed and paid'), { target: { value: '701' } });
    fireEvent.change(within(panel).getByLabelText('Reference'), { target: { value: 'GRA-78' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Record the payment' }));
    expect(await within(panel).findByText(/Recorded and posted/)).toBeTruthy();
    expect(calls.find((c) => c.path === 'books.recordTaxSettlement')!.input['filedMinor']).toBe('70100');
  });

  it('chart approval needs the review box, a name and a qualification — and sends the fingerprint shown', async () => {
    const calls = renderRecords({
      'books.chart': {
        ok: true,
        json: {
          status: 'none', fingerprint: FP, accountCount: 2, mappingCount: 1, approval: null,
          statementLines: [{ code: 'BS.PPE', section: 'ASSET', term: 'NON_CURRENT', label: 'Property, plant and equipment' }],
          accounts: [
            { id: ACC_PPE, code: '1600', name: 'Property and equipment', accountType: 'ASSET', reportLineKey: 'BS.PPE', isActive: true, roles: [] },
            { id: '018f3a1e-0000-7000-8000-0000000001a1', code: '1999', name: 'Suspense', accountType: 'ASSET', reportLineKey: 'line:1999', isActive: true, roles: [] },
          ],
        },
      },
      'books.approveChart': { ok: true, json: { approvalId: '018f3a1e-0000-7000-8000-0000000009d0', fingerprint: FP } },
    });
    const panel = await open('Chart of accounts');
    expect(await within(panel).findByText(/Not yet approved/)).toBeTruthy();
    expect(within(panel).getByText(/Not on any statement line.*1999 Suspense/)).toBeTruthy();
    const approve = within(panel).getByRole('button', { name: /Approve this version/ }) as HTMLButtonElement;
    fireEvent.change(within(panel).getByLabelText("Accountant's name"), { target: { value: 'A. Mensah' } });
    fireEvent.change(within(panel).getByLabelText('Qualification'), { target: { value: 'ICAG member 1234' } });
    expect(approve.disabled).toBe(true);
    fireEvent.click(within(panel).getByLabelText(/I have reviewed these accounts/));
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(calls.some((c) => c.path === 'books.approveChart')).toBe(true));
    expect(calls.find((c) => c.path === 'books.approveChart')!.input).toMatchObject({ fingerprint: FP, approverName: 'A. Mensah', qualification: 'ICAG member 1234' });
  });
});

describe('rule 5 — the accountant\'s gate is visible', () => {
  it('unconfirmed credit-loss rates say so and offer nothing to run', async () => {
    renderRecords({
      'books.allowancePreview': {
        ok: true,
        json: {
          inForce: false, reason: 'RATES_UNCONFIRMED',
          bands: [{ label: 'current', outstandingMinor: '100000', rateBp: 100 }, { label: '1-30', outstandingMinor: '50000', rateBp: 500 }],
          requiredMinor: '3500', currentMinor: '0', lastAsAt: null, deltaMinor: '3500',
        },
      },
    });
    const panel = await open('Credit-loss allowance');
    expect(await within(panel).findByText(/proposed but not confirmed by the accountant/)).toBeTruthy();
    expect(within(panel).getByText('5%')).toBeTruthy();
    expect(within(panel).queryByRole('button', { name: /Bring the allowance up to date/ })).toBeNull();
  });
});
