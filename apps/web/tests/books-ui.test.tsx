// @vitest-environment jsdom
/**
 * THE BOOKS SCREEN — tested for its three rules, not for rendering.
 *
 *  1. An EMPTY ledger is a state with a reason (the §2.8 accountant gate),
 *     never an error and never a silent blank.
 *  2. The mid-year balance-sheet gap is SHOWN and explained as unclosed
 *     profit — the screen must not hide it or pretend the sheet balances.
 *  3. Open posting exceptions render ABOVE the statements as an alert,
 *     because a statement over an incomplete ledger is quietly wrong.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ApiCallOptions, ApiEndpoint, ApiFetch } from '../src/data/api/client';
import { DEV_PLACEHOLDER_CURRENCY } from '../src/data/seed';
import { Books } from '../src/features/books/Books';
import { CurrencyProvider } from '../src/money/CurrencyContext';

const ENDPOINT: ApiEndpoint = { url: 'http://api.test', bearer: 'dev' };
const LOC = '018f3a1e-0000-7000-8000-00000000aaaa';

type Answer = { ok: true; json: unknown } | 'reject';

function router(answers: Readonly<Record<string, Answer>>): ApiFetch {
  return (url) => {
    const path = new URL(url).pathname.replace('/trpc/', '');
    const answer = answers[path];
    if (answer === undefined || answer === 'reject') return Promise.reject(new Error('no radio'));
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ result: { data: { json: answer.json } } }),
    });
  };
}

function options(answers: Readonly<Record<string, Answer>>): ApiCallOptions {
  return { endpoint: ENDPOINT, fetchFn: router(answers) };
}

const NO_EXCEPTIONS = { openCount: 0, exceptions: [] };
const EMPTY_TB = {
  accountCount: 0, rows: [], debitMinor: '0', creditMinor: '0', balanced: true, byLocation: [],
};

function statementRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accountId: '018f3a1e-0000-7000-8000-0000000000a1', code: '4100', name: 'Sales revenue',
    accountType: 'INCOME', reportLineKey: 'line:4100', locationId: null, locationCode: null,
    netDebitMinor: '-515000', amountMinor: '515000', ...over,
  };
}

function renderBooks(answers: Readonly<Record<string, Answer>>) {
  return render(
    <CurrencyProvider spec={DEV_PLACEHOLDER_CURRENCY}>
      <Books apiOptions={options(answers)} />
    </CurrencyProvider>,
  );
}

/** The P&L sheet is the first tab now; the ledger's trial balance is one click away. */
async function openTrialBalance(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Trial balance' }));
}

afterEach(cleanup);

describe('rule 1 — an empty ledger is a state with a reason', () => {
  it('says there is no chart of accounts yet, and why, and shows no error', async () => {
    renderBooks({
      'ledger.trialBalance': { ok: true, json: EMPTY_TB },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    await openTrialBalance();
    expect(await screen.findByText(/no chart of accounts yet/i)).toBeTruthy();
    expect(screen.getByText(/qualified accountant/i)).toBeTruthy();
    expect(screen.getByText(/deliberate, not a fault/i)).toBeTruthy();
    expect(screen.queryByText(/could not reach|refused/i)).toBeNull();
  });
});

describe('rule 2 — the balance sheet is as at a date, and is never forced to balance', () => {
  const line = (over: Record<string, unknown>) => ({
    key: 'k', label: 'Till cash', section: 'ASSET', kind: 'account', code: '1000',
    accountIds: ['018f3a1e-0000-7000-8000-0000000000a1'], amountMinor: '0', ...over,
  });
  const BS = {
    accountCount: 7,
    asAt: '2026-12-14',
    fiscalYear: { code: 'FY27', startsOn: '2026-08-01', endsOn: '2027-07-31' },
    indicative: false,
    lines: [
      line({ key: 'account:till', amountMinor: '824000' }),
      line({ key: 'overdraft:bank', label: 'Bank — overdrawn', section: 'LIABILITY', kind: 'overdraft', code: '1200', amountMinor: '103000' }),
      line({ key: 'customer_deposits', label: 'Customer deposits and advances', section: 'LIABILITY', kind: 'customer_deposits', code: null, amountMinor: '15000' }),
      line({ key: 'profit_for_year', label: 'Profit for the year', section: 'EQUITY', kind: 'profit_for_year', code: null, accountIds: [], amountMinor: '706000' }),
    ],
    reclassifications: [
      { kind: 'overdraft', amountMinor: '103000', detail: '1200 Bank has a credit balance, so it is shown as an overdraft.' },
    ],
    assetMinor: '824000', liabilityMinor: '118000', equityMinor: '706000',
    equityAndLiabilitiesMinor: '824000', balanced: true, differenceMinor: '0',
  };

  it('shows profit for the year in equity and says the sheet balances', async () => {
    renderBooks({
      'ledger.balanceSheetAsAt': { ok: true, json: BS },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Balance sheet/ }));
    const status = await screen.findByRole('status');
    expect(status.textContent).toMatch(/equal equity and liabilities exactly/i);
    expect(screen.getByText('Profit for the year')).toBeTruthy();
    expect(screen.getByText('Bank — overdrawn')).toBeTruthy();
    expect(screen.getByText('Customer deposits and advances')).toBeTruthy();
    expect(screen.getByText(/FY27/)).toBeTruthy();
  });

  it('lists what was reclassified, so nothing moves silently', async () => {
    renderBooks({
      'ledger.balanceSheetAsAt': { ok: true, json: BS },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Balance sheet/ }));
    const list = await screen.findByRole('region', { name: 'Reclassifications' });
    expect(list.textContent).toMatch(/shown as an overdraft/);
  });

  it('…and when it does NOT balance, it says so with the difference, as the failure it is', async () => {
    renderBooks({
      'ledger.balanceSheetAsAt': { ok: true, json: { ...BS, balanced: false, differenceMinor: '999' } },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Balance sheet/ }));
    expect((await screen.findByRole('status')).textContent).toMatch(/DOES NOT BALANCE/);
  });
});

describe('rule 3 — open exceptions are the headline', () => {
  it('renders an alert above the statements naming the incomplete ledger', async () => {
    renderBooks({
      'ledger.trialBalance': {
        ok: true,
        json: {
          accountCount: 7, rows: [statementRow()], debitMinor: '515000', creditMinor: '515000',
          balanced: true,
          byLocation: [{ locationId: LOC, debitMinor: '515000', creditMinor: '515000', balanced: true }],
        },
      },
      'ledger.postingExceptions': {
        ok: true,
        json: {
          openCount: 3,
          exceptions: [{
            exceptionId: '018f3a1e-0000-7000-8000-0000000000e1',
            sourceKind: 'cash_sale', sourceId: '018f3a1e-0000-7000-8000-0000000000e2',
            locationId: LOC, documentDate: '2026-08-15', postingRole: 'COGS',
            errorCode: 'GL_MAPPING_MISSING', errorDetail: '1 posting role(s) are not mapped: COGS',
            severity: 1, openedAt: '2026-08-15T09:00:00.000Z', resolvedAt: null,
          }],
        },
      },
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/3 settled document\(s\) have no journal entry/);
    expect(alert.textContent).toMatch(/cannot close/);
    expect(alert.textContent).toMatch(/GL_MAPPING_MISSING/);
  });

  it('a balanced trial balance says so at every location', async () => {
    renderBooks({
      'ledger.trialBalance': {
        ok: true,
        json: {
          accountCount: 7, rows: [statementRow()], debitMinor: '515000', creditMinor: '515000',
          balanced: true,
          byLocation: [{ locationId: LOC, debitMinor: '515000', creditMinor: '515000', balanced: true }],
        },
      },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    await openTrialBalance();
    expect(await screen.findByText(/sums to zero.*every location/i)).toBeTruthy();
  });

  it('an UNBALANCED one is the loud failure, naming the location', async () => {
    renderBooks({
      'ledger.trialBalance': {
        ok: true,
        json: {
          accountCount: 7, rows: [statementRow()], debitMinor: '515000', creditMinor: '514999',
          balanced: false,
          byLocation: [{ locationId: LOC, debitMinor: '515000', creditMinor: '514999', balanced: false }],
        },
      },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    await openTrialBalance();
    expect(await screen.findByText(/DOES NOT SUM TO ZERO/)).toBeTruthy();
    expect(screen.getByText(new RegExp(`location ${LOC}`))).toBeTruthy();
  });
});

describe('a per-location statement names the outlet', () => {
  it('shows the outlet code when rows carry one — three "Till cash" rows are unreadable without it', async () => {
    renderBooks({
      'ledger.trialBalance': {
        ok: true,
        json: {
          accountCount: 7,
          rows: [
            statementRow({ code: '1000', name: 'Till cash', locationId: LOC, locationCode: 'OUT-01', amountMinor: '12296645', netDebitMinor: '12296645', accountType: 'ASSET' }),
            statementRow({ code: '1000', name: 'Till cash', locationId: '018f3a1e-0000-7000-8000-00000000bbbb', locationCode: 'OUT-02', amountMinor: '15085852', netDebitMinor: '15085852', accountType: 'ASSET' }),
          ],
          debitMinor: '27382497', creditMinor: '27382497', balanced: true,
          byLocation: [
            { locationId: LOC, debitMinor: '12296645', creditMinor: '12296645', balanced: true },
            { locationId: '018f3a1e-0000-7000-8000-00000000bbbb', debitMinor: '15085852', creditMinor: '15085852', balanced: true },
          ],
        },
      },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    await openTrialBalance();
    expect(await screen.findByText('OUT-01')).toBeTruthy();
    expect(screen.getByText('OUT-02')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Outlet' })).toBeTruthy();
  });

  it('…and omits the column entirely on a consolidated statement', async () => {
    renderBooks({
      'ledger.trialBalance': {
        ok: true,
        json: {
          accountCount: 7, rows: [statementRow()], debitMinor: '515000', creditMinor: '515000',
          balanced: true, byLocation: [],
        },
      },
      'ledger.postingExceptions': { ok: true, json: NO_EXCEPTIONS },
    });
    await openTrialBalance();
    await screen.findByText('Sales revenue');
    expect(screen.queryByRole('columnheader', { name: 'Outlet' })).toBeNull();
  });
});

describe('with the radio off, it refuses out loud', () => {
  it('shows the shared refusal, never a blank ledger', async () => {
    renderBooks({});
    await openTrialBalance();
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText(/no chart of accounts yet/i)).toBeNull();
  });
});
