/**
 * THE BOOKS — the P&L sheet and expenses (management figures), then the
 * ledger's own trial balance, P&L, balance sheet and the close gate's queue.
 *
 * The first tab, the P&L SHEET (./ProfitSheet.tsx), is the founder's "actual
 * P&L": sales, cost of goods sold and recorded expenses, computed from
 * operational records. It is NOT the ledger — it reads the operational records
 * directly, whether or not the sweep has posted them yet (expenses and goods
 * receipts now do post) — and it says so on its face. The ledger tabs
 * below keep every rule they had:
 *
 * Three rules, in order of how expensive they are to break:
 *
 * 1. AN EMPTY LEDGER IS A STATE, NOT AN ERROR. Until a qualified accountant
 *    has reviewed and seeded the chart of accounts (CLAUDE.md §2.8;
 *    open-questions Q6), every tenant's ledger is empty, and this screen says
 *    exactly that — including WHY, because "no data" with no reason reads as
 *    a bug and trains people to refresh instead of to act.
 *
 * 2. THE BALANCE SHEET IS AS AT A DATE AND IS NEVER FORCED TO BALANCE. Profit
 *    for the year is DERIVED (revenue less expenses from the year's start to
 *    the date) and earlier years not yet closed sit in retained earnings, so
 *    a sound ledger balances mid-year without a close. When it does not, the
 *    screen says so with the difference — a screen that hid it, or "fixed"
 *    it, would be lying about the one number the §2.8 reviewer checks first.
 *    Customers in credit, net tax and overdrafts are reclassified for
 *    presentation and LISTED, so nothing moves silently.
 *
 * 3. OPEN POSTING EXCEPTIONS ARE THE HEADLINE, NOT A FOOTNOTE. Each one is a
 *    settled document with no journal entry — revenue missing from the books
 *    — and the close gate refuses while any exists. They render above the
 *    statements because a statement over an incomplete ledger is quietly
 *    wrong, and quietly wrong is this project's recorded defect class.
 */
import { useState, type ReactNode } from 'react';
import {
  fetchBalanceSheetAsAt,
  fetchPostingExceptions,
  fetchProfitAndLoss,
  fetchTrialBalance,
  type PresentedLine,
  type PresentedSection,
  type StatementRow,
} from '../../data/api/ledger';
import type { ApiCallOptions } from '../../data/api/client';
import type { PermissionsState } from '../../data/api/session';
import { useApiQuery } from '../../data/api/use-api-query';
import { Money } from '../../money/Money';
import { Icon } from '../../ui/Icon';
import { FetchedAt, ServerPending, ServerUnavailable } from '../shell/ServerAnswer';
import { ProfitSheetView } from './ProfitSheet';
import { BooksRecords } from './BooksRecords';
import { PurchaseTaxSwitch } from './BooksSettings';

const WHAT = 'The books';

type Tab = 'pl-sheet' | 'trial-balance' | 'profit-and-loss' | 'balance-sheet' | 'records';

function EmptyLedger({ openExceptions }: { readonly openExceptions: number }): ReactNode {
  return (
    <section className="books-empty" role="status">
      <Icon name="tag" size={24} />
      <h3>There is no chart of accounts yet</h3>
      <p>
        The ledger machinery is ready, but the accounts themselves are set up together with a
        qualified accountant, and that review has not happened yet. Until it does, nothing posts
        and these statements stay empty — that is deliberate, not a fault.
      </p>
      {openExceptions > 0 ? (
        <p className="books-empty-warn">
          {openExceptions} document(s) are already waiting to be posted when the accounts exist.
        </p>
      ) : null}
    </section>
  );
}

function StatementTable({ rows }: { readonly rows: readonly StatementRow[] }): ReactNode {
  // A per-location statement repeats the same account once per outlet. Without
  // the outlet's own code beside it, a reader sees three rows reading "Till
  // cash" and cannot use the statement — found the moment a month of demo
  // data existed, and invisible on the empty ledger this screen was built
  // against. The column appears only when the rows actually carry locations.
  const perLocation = rows.some((r) => r.locationCode !== null);
  return (
    <table className="books-table">
      <thead>
        <tr>
          <th>Code</th>
          <th>Account</th>
          {perLocation ? <th>Outlet</th> : null}
          <th className="numeric">Amount</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.accountId}:${r.locationId ?? ''}`}>
            <td className="tabular">{r.code}</td>
            <td>{r.name}</td>
            {perLocation ? <td className="tabular">{r.locationCode ?? '—'}</td> : null}
            <td className="numeric">
              <Money amount={r.amountMinor} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TrialBalanceView({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const { state, refresh } = useApiQuery(() => fetchTrialBalance({}, apiOptions), [apiOptions]);
  if (state.status === 'loading') return <ServerPending shape="table" what={WHAT} rows={4} slow={state.slow} />;
  if (state.status === 'failed') {
    return <ServerUnavailable what={WHAT} failure={state.failure} onRetry={refresh} />;
  }
  const tb = state.data;
  if (tb.accountCount === 0) return <EmptyLedger openExceptions={0} />;
  return (
    <div className="books-statement">
      <p className={tb.balanced ? 'books-ok' : 'books-attn'} role="status">
        {tb.balanced
          ? 'The trial balance sums to zero — for the whole business and at every location.'
          : 'THE TRIAL BALANCE DOES NOT SUM TO ZERO. Something is recorded wrongly, and closing is blocked until it is found.'}
      </p>
      {tb.byLocation.some((l) => !l.balanced) ? (
        <ul className="books-attn-list">
          {tb.byLocation
            .filter((l) => !l.balanced)
            .map((l) => (
              <li key={l.locationId} className="tabular">
                location {l.locationId}: Dr <Money amount={l.debitMinor} /> / Cr{' '}
                <Money amount={l.creditMinor} />
              </li>
            ))}
        </ul>
      ) : null}
      <StatementTable rows={tb.rows} />
      <FetchedAt atMs={state.fetchedAtMs} />
    </div>
  );
}

function ProfitAndLossView({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const { state, refresh } = useApiQuery(() => fetchProfitAndLoss({}, apiOptions), [apiOptions]);
  if (state.status === 'loading') return <ServerPending shape="table" what={WHAT} rows={4} slow={state.slow} />;
  if (state.status === 'failed') {
    return <ServerUnavailable what={WHAT} failure={state.failure} onRetry={refresh} />;
  }
  const pl = state.data;
  if (pl.accountCount === 0) return <EmptyLedger openExceptions={0} />;
  return (
    <div className="books-statement">
      <dl className="books-totals">
        <div>
          <dt>Income</dt>
          <dd>
            <Money amount={pl.revenueMinor} />
          </dd>
        </div>
        <div>
          <dt>Expenses</dt>
          <dd>
            <Money amount={pl.expenseMinor} />
          </dd>
        </div>
        <div className="books-result">
          <dt>{pl.resultMinor < 0n ? 'Loss' : 'Profit'}</dt>
          <dd>
            <Money amount={pl.resultMinor < 0n ? -pl.resultMinor : pl.resultMinor} />
          </dd>
        </div>
      </dl>
      <StatementTable rows={pl.rows} />
      <FetchedAt atMs={state.fetchedAtMs} />
    </div>
  );
}

/** This device's calendar date — a default for the picker, never a trading day. */
function localToday(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const SECTION_TITLE: Record<PresentedSection, string> = {
  ASSET: 'Assets',
  LIABILITY: 'Liabilities',
  EQUITY: 'Equity',
};

function SheetSection({
  section,
  lines,
  totalMinor,
}: {
  readonly section: PresentedSection;
  readonly lines: readonly PresentedLine[];
  readonly totalMinor: bigint;
}): ReactNode {
  return (
    <>
      <tr className="books-section">
        <th colSpan={3} scope="rowgroup">
          {SECTION_TITLE[section]}
        </th>
      </tr>
      {lines.map((l) => (
        <tr key={l.key} className={l.kind === 'account' ? undefined : 'books-derived'}>
          <td className="tabular">{l.code ?? ''}</td>
          <td>{l.label}</td>
          <td className="numeric">
            <Money amount={l.amountMinor} />
          </td>
        </tr>
      ))}
      <tr className="books-subtotal">
        <td />
        <td>Total {SECTION_TITLE[section].toLowerCase()}</td>
        <td className="numeric">
          <Money amount={totalMinor} />
        </td>
      </tr>
    </>
  );
}

function BalanceSheetView({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const [asAt, setAsAt] = useState(localToday);
  const { state, refresh } = useApiQuery(
    () => fetchBalanceSheetAsAt({ asAt }, apiOptions),
    [apiOptions, asAt],
  );
  const picker = (
    <label className="books-asat">
      As at <input type="date" value={asAt} onChange={(e) => e.target.value !== '' && setAsAt(e.target.value)} />
    </label>
  );
  if (state.status === 'loading') return <ServerPending shape="table" what={WHAT} rows={4} slow={state.slow} />;
  if (state.status === 'failed') {
    return (
      <div className="books-statement">
        {picker}
        <ServerUnavailable what={WHAT} failure={state.failure} onRetry={refresh} />
      </div>
    );
  }
  const bs = state.data;
  if (bs.accountCount === 0) return <EmptyLedger openExceptions={0} />;
  const of = (section: PresentedSection) => bs.lines.filter((l) => l.section === section);
  return (
    <div className="books-statement">
      {picker}
      <p className="books-note">
        Financial year {bs.fiscalYear.code} ({bs.fiscalYear.startsOn} to {bs.fiscalYear.endsOn}).
        Profit for the year runs from the start of the year to this date; earlier years not yet
        closed are shown in retained earnings.
      </p>
      {/* Never hidden, never forced: a sheet that does not balance is a ledger
          defect, and says so with the difference. */}
      <p className={bs.balanced ? 'books-ok' : 'books-attn'} role="status">
        {bs.balanced ? (
          <>
            Assets of <Money amount={bs.assetMinor} /> equal equity and liabilities exactly.
          </>
        ) : (
          <>
            THE BALANCE SHEET DOES NOT BALANCE: assets exceed equity and liabilities by{' '}
            <Money amount={bs.differenceMinor} />. Something is recorded wrongly, and it must be
            found before anything is closed.
          </>
        )}
      </p>
      {bs.indicative ? (
        <p className="books-note">
          Narrowed to some locations: shared accounts such as the bank are not any one outlet&rsquo;s,
          so this is a guide, not a statement.
        </p>
      ) : null}
      <table className="books-table">
        <thead>
          <tr>
            <th>Code</th>
            <th>Line</th>
            <th className="numeric">Amount</th>
          </tr>
        </thead>
        <tbody>
          <SheetSection section="ASSET" lines={of('ASSET')} totalMinor={bs.assetMinor} />
          <SheetSection section="LIABILITY" lines={of('LIABILITY')} totalMinor={bs.liabilityMinor} />
          <SheetSection section="EQUITY" lines={of('EQUITY')} totalMinor={bs.equityMinor} />
          <tr className="books-subtotal">
            <td />
            <td>Total equity and liabilities</td>
            <td className="numeric">
              <Money amount={bs.equityAndLiabilitiesMinor} />
            </td>
          </tr>
        </tbody>
      </table>
      {bs.reclassifications.length === 0 ? null : (
        <section className="books-reclass" aria-label="Reclassifications">
          <h3>Shown differently from the ledger</h3>
          <ul>
            {bs.reclassifications.map((r) => (
              <li key={r.kind}>{r.detail}</li>
            ))}
          </ul>
        </section>
      )}
      <FetchedAt atMs={state.fetchedAtMs} />
    </div>
  );
}

/**
 * Stable identity for the default. An inline `= {}` default is a NEW object
 * every render, the query below lists it as a dependency, so every answer
 * re-rendered, re-fetched and re-rendered again — thousands of requests a
 * minute on a metered connection while this screen was open.
 */
const NO_OPTIONS: ApiCallOptions = {};

export function Books({
  apiOptions = NO_OPTIONS,
  permissions,
}: {
  readonly apiOptions?: ApiCallOptions;
  /** For the "Record expense" affordance only. The server re-checks every write. */
  readonly permissions?: PermissionsState | undefined;
}): ReactNode {
  const [tab, setTab] = useState<Tab>('pl-sheet');
  const exceptions = useApiQuery(() => fetchPostingExceptions(apiOptions), [apiOptions]);

  return (
    <section className="books-screen">
      <header className="books-head">
        <h2>The books</h2>
        <p className="books-note">
          The P&amp;L sheet is your management view: what you sold, what it cost you and the
          expenses you record here. The ledger tabs are written by the system from settled
          documents and cannot be edited — a correction is always a new, reversing entry.
        </p>
      </header>

      {exceptions.state.status === 'ready' && exceptions.state.data.openCount > 0 ? (
        <section className="books-exceptions" role="alert">
          <Icon name="alert" size={20} />
          <div>
            <strong>
              {exceptions.state.data.openCount} settled document(s) have no journal entry.
            </strong>{' '}
            The statements below are incomplete until these post, and the period cannot close.
            <ul>
              {exceptions.state.data.exceptions.slice(0, 5).map((e) => (
                <li key={e.exceptionId} className="tabular">
                  {e.sourceKind} · {e.documentDate} · {e.errorCode}
                  {e.errorDetail === null ? '' : ` — ${e.errorDetail}`}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}

      <PurchaseTaxSwitch apiOptions={apiOptions} permissions={permissions} />

      <nav className="books-tabs" aria-label="Statements">
        {(
          [
            ['pl-sheet', 'P&L sheet'],
            ['trial-balance', 'Trial balance'],
            ['profit-and-loss', 'Ledger P&L'],
            ['balance-sheet', 'Balance sheet'],
            ['records', 'Records'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`books-tab pressable${tab === id ? ' books-tab-active' : ''}`}
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      {tab === 'pl-sheet' ? <ProfitSheetView apiOptions={apiOptions} permissions={permissions} /> : null}
      {tab === 'trial-balance' ? <TrialBalanceView apiOptions={apiOptions} /> : null}
      {tab === 'profit-and-loss' ? <ProfitAndLossView apiOptions={apiOptions} /> : null}
      {tab === 'balance-sheet' ? <BalanceSheetView apiOptions={apiOptions} /> : null}
      {tab === 'records' ? <BooksRecords apiOptions={apiOptions} permissions={permissions} /> : null}
    </section>
  );
}
