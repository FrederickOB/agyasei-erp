/**
 * ACCOUNTING RECORDS — the documents the ledger mostly works out (Group B),
 * and, from BooksRecordsC.tsx, those only a person can supply (Group C).
 *
 * Every panel is PRE-FILLED by a query from what the system already holds;
 * the person supplies only what the ledger cannot know — a date, a reference,
 * the account the money left from, a figure printed on paper. Four rules:
 *
 *  1. THE SERVER IS THE AUTHORITY. A figure the person was shown (the tax
 *     net, the allowance required, the chart fingerprint) goes back with the
 *     write; if the ledger moved underneath them, the server refuses and the
 *     panel reloads. Nobody is booked against a number they did not see.
 *  2. NOTHING IS FORCED TO BALANCE. The opening position's retained earnings
 *     are typed, never filled in; a difference is shown and must be found.
 *  3. THE ACCOUNTANT'S GATES ARE VISIBLE. Policy and chart show "proposed" vs
 *     "confirmed" in words; costing, landed costs and the allowance say they
 *     wait for confirmation rather than quietly doing nothing.
 *  4. EACH FORM MINTS ITS IDEMPOTENCY KEY ONCE and keeps it across retries:
 *     a double tap is one document. All of this is online accounting —
 *     refused offline, out loud, with nothing queued.
 *
 * Each panel mounts only when opened, so the screen runs no query it does
 * not show. The server re-checks every permission; the capability checks here
 * only decide which controls to offer.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { format } from '@erp/money';
import {
  approveChart,
  confirmBooksPolicy,
  fetchAllowancePreview,
  fetchBooksPolicy,
  fetchChart,
  fetchLandedCostDraft,
  fetchOpeningDraft,
  fetchPayrollOwed,
  fetchSupplierInvoiceDraft,
  fetchTaxProposal,
  proposeBooksPolicy,
  recordLandedCost,
  recordOpeningBalance,
  recordPayrollPayment,
  recordSupplierInvoice,
  recordTaxSettlement,
  runAllowance,
  type ChartState,
  type OpeningParty,
} from '../../data/api/books';
import type { ApiCallOptions } from '../../data/api/client';
import { CAPABILITY, holdsCapability, type PermissionsState } from '../../data/api/session';
import { useApiQuery } from '../../data/api/use-api-query';
import { useCurrencySpec } from '../../money/CurrencyContext';
import { Money } from '../../money/Money';
import { parseMoneyOrNull } from '../../money/parse-input';
import { formatQtyScaled } from '../../lib/quantity';
import {
  Loading,
  Panel,
  PaymentForm,
  PostingNote,
  Refused,
  localToday,
  useWrite,
} from './records-kit';
import {
  AssetRegisterPanel,
  EquityPanel,
  IncomeTaxPanel,
  LoansPanel,
  ManualJournalPanel,
  PurchaseReturnPanel,
  SupplierPaymentPanel,
  WriteDownPanel,
} from './BooksRecordsC';

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

/** A calendar date plus whole days, in UTC so no timezone moves the answer. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * A percentage typed with at most two decimals → basis points, exactly.
 * `'2.5'` → 250. Null for anything else, including over 100%.
 */
export function percentToBp(text: string): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (m === null) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return bp <= 10_000 ? bp : null;
}

export function bpToPercent(bp: number): string {
  const whole = Math.floor(bp / 100);
  const frac = bp % 100;
  return frac === 0 ? String(whole) : `${String(whole)}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
}

/** The ageing bands a set of edges makes: not yet due, each band, and the tail. */
export function bandNames(edges: readonly number[]): string[] {
  const names = ['Not yet due'];
  let prev = 0;
  for (const e of edges) {
    names.push(`${String(prev + 1)}–${String(e)} days overdue`);
    prev = e;
  }
  names.push(`Over ${String(prev)} days overdue`);
  return names;
}

// ---------------------------------------------------------------------------
// The chart of accounts and its statement lines — approved by the accountant
// ---------------------------------------------------------------------------

function ChartPanel({ apiOptions, canApprove }: { readonly apiOptions: ApiCallOptions; readonly canApprove: boolean }): ReactNode {
  const chart = useApiQuery(() => fetchChart(apiOptions), [apiOptions]);
  return (
    <Loading state={chart.state} what="The chart of accounts" refresh={chart.refresh}>
      {(c) => <ChartBody chart={c} apiOptions={apiOptions} canApprove={canApprove} refresh={chart.refresh} />}
    </Loading>
  );
}

function ChartBody({
  chart,
  apiOptions,
  canApprove,
  refresh,
}: {
  readonly chart: ChartState;
  readonly apiOptions: ApiCallOptions;
  readonly canApprove: boolean;
  readonly refresh: () => void;
}): ReactNode {
  const [name, setName] = useState('');
  const [qualification, setQualification] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const write = useWrite(refresh);
  const lineCodes = new Set(chart.statementLines.map((l) => l.code));
  const sheet = chart.accounts.filter((a) => ['ASSET', 'LIABILITY', 'EQUITY'].includes(a.accountType));
  const unplaced = sheet.filter((a) => !lineCodes.has(a.reportLineKey));

  return (
    <>
      <p role="status" className={chart.status === 'approved' ? 'books-ok' : 'books-attn'}>
        {chart.status === 'approved' && chart.approval !== null
          ? `Approved by ${chart.approval.approverName} (${chart.approval.qualification}) on ${chart.approval.approvedAt.slice(0, 10)}.`
          : chart.status === 'stale'
            ? 'The chart has changed since it was approved. It needs approving again before the ledger is relied on.'
            : 'Not yet approved. A qualified accountant reviews it before the books are relied on.'}
      </p>
      <p className="books-note">
        {chart.accountCount} accounts, {chart.mappingCount} posting mappings. Version{' '}
        <code className="tabular">{chart.fingerprint.slice(0, 12)}</code>.
      </p>
      <table className="books-table">
        <thead>
          <tr>
            <th>Statement line</th>
            <th>Accounts on it</th>
          </tr>
        </thead>
        <tbody>
          {chart.statementLines.map((l) => {
            const on = sheet.filter((a) => a.reportLineKey === l.code);
            return (
              <tr key={l.code}>
                <td>
                  {l.label}
                  {l.term === null ? '' : ` · ${l.term === 'CURRENT' ? 'current' : 'non-current'}`}
                </td>
                <td>{on.length === 0 ? <span className="books-note">none</span> : on.map((a) => `${a.code} ${a.name}`).join(' · ')}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {unplaced.length > 0 ? (
        <p className="books-attn">
          Not on any statement line (shown under its own name): {unplaced.map((a) => `${a.code} ${a.name}`).join(' · ')}
        </p>
      ) : null}

      {canApprove && chart.status !== 'approved' ? (
        <form
          className="books-record-form"
          onSubmit={(e) => {
            e.preventDefault();
            void write.run((key) =>
              approveChart(
                { idempotencyKey: key, fingerprint: chart.fingerprint, approverName: name.trim(), qualification: qualification.trim() },
                apiOptions,
              ),
            );
          }}
        >
          <div className="expense-form-grid">
            <label className="tender-field">
              Accountant's name
              <input className="expense-input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="tender-field">
              Qualification
              <input
                className="expense-input"
                value={qualification}
                maxLength={200}
                placeholder="e.g. Chartered accountant, member no."
                onChange={(e) => setQualification(e.target.value)}
              />
            </label>
          </div>
          <label className="books-check">
            <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
            I have reviewed these accounts, the statement line each is shown on, and the posting roles they carry.
          </label>
          <Refused text={write.failure} />
          <button
            type="submit"
            className="office-btn pressable"
            disabled={write.busy || !reviewed || name.trim() === '' || qualification.trim() === ''}
          >
            {write.busy ? 'Approving…' : 'Approve this version of the chart'}
          </button>
        </form>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Accounting policy — proposed, then confirmed by the accountant
// ---------------------------------------------------------------------------

function PolicyPanel({
  apiOptions,
  canPropose,
  canConfirm,
}: {
  readonly apiOptions: ApiCallOptions;
  readonly canPropose: boolean;
  readonly canConfirm: boolean;
}): ReactNode {
  const policy = useApiQuery(() => fetchBooksPolicy(apiOptions), [apiOptions]);
  const write = useWrite(policy.refresh);
  const [editing, setEditing] = useState(false);

  return (
    <Loading state={policy.state} what="The accounting policy" refresh={policy.refresh}>
      {(s) => {
        const p = s.policy;
        return (
          <>
            {p === null ? (
              <p className="books-attn" role="status">
                No policy yet. Cost of sales does not post, landed costs and the credit-loss allowance cannot be
                recorded, until one is proposed and the accountant confirms it.
              </p>
            ) : (
              <>
                <p className={p.confirmedAt === null ? 'books-attn' : 'books-ok'} role="status">
                  {p.confirmedAt === null
                    ? 'Proposed — not in force until the accountant confirms it.'
                    : `Confirmed on ${p.confirmedAt.slice(0, 10)}. In force.`}
                </p>
                <dl className="books-totals">
                  <dt>Stock costing</dt>
                  <dd>{p.costingMethod === 'WEIGHTED_AVERAGE' ? 'Weighted average' : 'Not set — sales carry no cost'}</dd>
                  <dt>Freight, duty and clearing</dt>
                  <dd>{p.landedCostAllocation === 'BY_VALUE' ? 'Split across a receipt by line value' : 'Not set'}</dd>
                  <dt>Credit-loss rates</dt>
                  <dd>
                    {p.creditLoss === null
                      ? 'Not set'
                      : bandNames(p.creditLoss.bandDays)
                          .map((n, i) => `${n}: ${bpToPercent(p.creditLoss!.ratesBp[i] ?? 0)}%`)
                          .join(' · ')}
                  </dd>
                </dl>
                {canConfirm && p.confirmedAt === null ? (
                  <>
                    <Refused text={write.failure} />
                    <button
                      type="button"
                      className="office-btn pressable"
                      disabled={write.busy}
                      onClick={() => void write.run((key) => confirmBooksPolicy({ idempotencyKey: key, policyId: p.id }, apiOptions))}
                    >
                      {write.busy ? 'Confirming…' : 'Confirm this policy'}
                    </button>
                  </>
                ) : null}
              </>
            )}
            {canPropose && !editing ? (
              <button type="button" className="office-tab pressable" onClick={() => setEditing(true)}>
                {p === null ? 'Propose a policy' : 'Propose a change'}
              </button>
            ) : null}
            {canPropose && editing ? (
              <PolicyForm
                apiOptions={apiOptions}
                initial={p}
                defaultBandDays={s.defaultBandDays}
                onDone={() => {
                  setEditing(false);
                  policy.refresh();
                }}
              />
            ) : null}
          </>
        );
      }}
    </Loading>
  );
}

function PolicyForm({
  apiOptions,
  initial,
  defaultBandDays,
  onDone,
}: {
  readonly apiOptions: ApiCallOptions;
  readonly initial: { readonly costingMethod: string | null; readonly landedCostAllocation: string | null; readonly creditLoss: { readonly bandDays: readonly number[]; readonly ratesBp: readonly number[] } | null } | null;
  readonly defaultBandDays: readonly number[];
  readonly onDone: () => void;
}): ReactNode {
  const [costing, setCosting] = useState(initial?.costingMethod === 'WEIGHTED_AVERAGE');
  const [landed, setLanded] = useState(initial?.landedCostAllocation === 'BY_VALUE');
  const [withRates, setWithRates] = useState(initial?.creditLoss != null);
  const startEdges = initial?.creditLoss?.bandDays ?? defaultBandDays;
  const [edgesText, setEdgesText] = useState(startEdges.join(', '));
  const [rates, setRates] = useState<string[]>(() =>
    initial?.creditLoss?.ratesBp.map(bpToPercent) ?? Array.from({ length: startEdges.length + 2 }, () => ''),
  );
  const [note, setNote] = useState('');
  const write = useWrite(onDone);

  const edges = useMemo(() => {
    const parts = edgesText.split(',').map((x) => x.trim()).filter((x) => x !== '');
    if (parts.length === 0 || parts.some((x) => !/^\d{1,4}$/.test(x))) return null;
    const n = parts.map(Number);
    return n.every((v, i) => v >= 1 && (i === 0 || v > n[i - 1]!)) ? n : null;
  }, [edgesText]);
  const names = edges === null ? [] : bandNames(edges);
  const bps = names.map((_, i) => percentToBp(rates[i] ?? ''));
  const ratesOk = !withRates || (edges !== null && bps.every((b) => b !== null));

  return (
    <form
      className="books-record-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ratesOk) return;
        void write.run((key) =>
          proposeBooksPolicy(
            {
              idempotencyKey: key,
              costingMethod: costing ? 'WEIGHTED_AVERAGE' : null,
              landedCostAllocation: landed ? 'BY_VALUE' : null,
              creditLoss: withRates && edges !== null ? { bandDays: edges, ratesBp: bps as number[] } : null,
              ...(note.trim() === '' ? {} : { note: note.trim() }),
            },
            apiOptions,
          ),
        );
      }}
    >
      <label className="books-check">
        <input type="checkbox" checked={costing} onChange={(e) => setCosting(e.target.checked)} />
        Cost stock at weighted average (cost of sales posts once confirmed)
      </label>
      <label className="books-check">
        <input type="checkbox" checked={landed} onChange={(e) => setLanded(e.target.checked)} />
        Split freight, duty and clearing across a receipt by each line's value
      </label>
      <label className="books-check">
        <input type="checkbox" checked={withRates} onChange={(e) => setWithRates(e.target.checked)} />
        Hold an allowance for customer debts that may not be paid
      </label>
      {withRates ? (
        <fieldset className="books-rates">
          <label className="tender-field">
            Band edges, in days overdue
            <input
              className="expense-input tabular"
              aria-label="Band edges, in days overdue"
              value={edgesText}
              onChange={(e) => {
                setEdgesText(e.target.value);
                const n = e.target.value.split(',').filter((x) => x.trim() !== '').length;
                setRates((r) => Array.from({ length: n + 2 }, (_, i) => r[i] ?? ''));
              }}
            />
            {edges === null ? <span className="expense-form-problem">Whole days, increasing, separated by commas — e.g. 30, 60, 90.</span> : null}
          </label>
          {names.map((n, i) => (
            <label key={n} className="tender-field">
              {n} — % held
              <input
                className="expense-input tabular"
                inputMode="decimal"
                value={rates[i] ?? ''}
                aria-invalid={bps[i] === null}
                onChange={(e) => setRates((r) => r.map((x, j) => (j === i ? e.target.value : x)))}
              />
            </label>
          ))}
        </fieldset>
      ) : null}
      <label className="tender-field">
        Note <span className="expense-form-optional">(optional)</span>
        <input className="expense-input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </label>
      <p className="books-note">A proposal changes nothing until the accountant confirms it.</p>
      <Refused text={write.failure} />
      <button type="submit" className="office-btn pressable" disabled={write.busy || !ratesOk}>
        {write.busy ? 'Saving…' : 'Propose'}
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// The opening position
// ---------------------------------------------------------------------------

interface TypedLine {
  readonly accountId: string;
  readonly side: 'DEBIT' | 'CREDIT';
  readonly amount: string;
}

/** What one customer owed on the day (0043). */
interface ReceivableLine {
  readonly customerId: string;
  readonly locationId: string;
  readonly amount: string;
  readonly dueDate: string;
}

/** What was owed to one supplier (0043): one of their unpaid bills. */
interface PayableLine {
  readonly supplierId: string;
  readonly locationId: string;
  readonly invoiceRef: string;
  readonly invoiceDate: string;
  readonly dueDate: string;
  readonly amount: string;
}

function PartySelect({
  label, value, parties, onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly parties: readonly OpeningParty[];
  readonly onChange: (id: string) => void;
}): ReactNode {
  return (
    <select className="expense-input" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{`Choose ${label.toLowerCase()}…`}</option>
      {parties.map((p) => (
        <option key={p.id} value={p.id}>
          {p.code} {p.name}
        </option>
      ))}
    </select>
  );
}

function OpeningPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const draft = useApiQuery(() => fetchOpeningDraft(apiOptions), [apiOptions]);
  const spec = useCurrencySpec();
  const [asAt, setAsAt] = useState(localToday);
  const [capital, setCapital] = useState('');
  const [reSign, setReSign] = useState<'PROFIT' | 'LOSS'>('PROFIT');
  const [re, setRe] = useState('');
  const [lines, setLines] = useState<TypedLine[]>([]);
  const [owedIn, setOwedIn] = useState<ReceivableLine[]>([]);
  const [owedOut, setOwedOut] = useState<PayableLine[]>([]);
  const write = useWrite(draft.refresh);

  return (
    <Loading state={draft.state} what="The opening position" refresh={draft.refresh}>
      {(d) => {
        if (d.recorded !== null) {
          return (
            <>
              <p className="books-ok" role="status">
                Recorded as at {d.recorded.asAt}: stated capital <Money amount={d.recorded.statedCapitalMinor} />, retained
                earnings <Money amount={d.recorded.retainedEarningsMinor} />. It is recorded once; a correction is a journal.
              </p>
              {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
            </>
          );
        }
        const parsedLines = lines.map((l) => ({ ...l, minor: parseMoneyOrNull(l.amount, spec) }));
        const typedNet = parsedLines.reduce((a, l) => a + (l.minor ?? 0n) * (l.side === 'DEBIT' ? 1n : -1n), 0n);
        const capitalMinor = capital.trim() === '' ? 0n : parseMoneyOrNull(capital, spec);
        const reAbs = parseMoneyOrNull(re, spec);
        const reMinor = reAbs === null ? null : reSign === 'LOSS' ? -reAbs : reAbs;
        const parsedIn = owedIn.map((l) => ({ ...l, minor: parseMoneyOrNull(l.amount, spec) }));
        const parsedOut = owedOut.map((l) => ({ ...l, minor: parseMoneyOrNull(l.amount, spec) }));
        const partiesNet =
          parsedIn.reduce((a, l) => a + (l.minor ?? 0n), 0n) - parsedOut.reduce((a, l) => a + (l.minor ?? 0n), 0n);
        const implied = capitalMinor === null ? null : d.derivedNetMinor + typedNet + partiesNet - capitalMinor;
        const difference = implied === null || reMinor === null ? null : implied - reMinor;
        const linesOk = parsedLines.every((l) => l.accountId !== '' && l.minor !== null && l.minor > 0n);
        const inOk = parsedIn.every((l) => l.customerId !== '' && l.locationId !== '' && l.dueDate !== '' && l.minor !== null && l.minor > 0n);
        const outOk = parsedOut.every(
          (l) =>
            l.supplierId !== '' && l.locationId !== '' && l.invoiceRef.trim() !== '' && l.invoiceDate !== '' &&
            l.invoiceDate <= asAt && l.dueDate >= l.invoiceDate && l.minor !== null && l.minor > 0n,
        );
        const ready =
          d.rootLocationId !== null && d.uncostedStockLines === 0 && capitalMinor !== null && reMinor !== null &&
          linesOk && inOk && outOk && difference === 0n;
        const at = d.rootLocationId ?? '';

        return (
          <form
            className="books-record-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!ready || d.rootLocationId === null || capitalMinor === null || reMinor === null) return;
              const root = d.rootLocationId;
              void write.run((key) =>
                recordOpeningBalance(
                  {
                    idempotencyKey: key,
                    asAt,
                    statedCapitalMinor: capitalMinor.toString(),
                    retainedEarningsMinor: reMinor.toString(),
                    typed: parsedLines.map((l) => ({
                      accountId: l.accountId, locationId: root, side: l.side, amountMinor: (l.minor ?? 0n).toString(),
                    })),
                    receivables: parsedIn.map((l) => ({
                      customerId: l.customerId, locationId: l.locationId, dueDate: l.dueDate, amountMinor: (l.minor ?? 0n).toString(),
                    })),
                    payables: parsedOut.map((l) => ({
                      supplierId: l.supplierId, locationId: l.locationId, invoiceRef: l.invoiceRef.trim(),
                      invoiceDate: l.invoiceDate, dueDate: l.dueDate, amountMinor: (l.minor ?? 0n).toString(),
                    })),
                  },
                  apiOptions,
                ),
              );
            }}
          >
            <p className="books-note">
              What the system already knows is filled in. Type what it does not know — capital, fixed assets, loans, what each
              customer owed and what was owed to each supplier — and the retained earnings from the accountant. They must
              agree; the system never fills the difference in. A business that has not traded yet leaves the customers and
              suppliers empty.
            </p>
            <dl className="books-totals">
              <dt>Stock, from the opening count</dt>
              <dd><Money amount={d.stockMinor} /></dd>
              <dt>Bank, mobile money and cash, from the cash accounts</dt>
              <dd><Money amount={d.cashMinor} /></dd>
            </dl>
            {d.uncostedStockLines > 0 ? (
              <p className="books-attn" role="alert">
                {d.uncostedStockLines} opening stock line(s) have no unit cost. Cost them before opening the books.
              </p>
            ) : null}
            {d.rootLocationId === null ? (
              <p className="books-attn" role="alert">The business needs exactly one top-level location to book the opening position at.</p>
            ) : null}

            <label className="tender-field">
              As at
              <input className="expense-input" type="date" value={asAt} onChange={(e) => e.target.value !== '' && setAsAt(e.target.value)} />
            </label>

            <fieldset className="books-rates">
              <legend>Other assets, liabilities and equity</legend>
              {lines.map((l, i) => (
                <div key={i} className="books-typed-line">
                  <select
                    className="expense-input"
                    aria-label="Account"
                    value={l.accountId}
                    onChange={(e) => setLines((ls) => ls.map((x, j) => (j === i ? { ...x, accountId: e.target.value } : x)))}
                  >
                    <option value="">Choose an account…</option>
                    {d.accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.code} {a.name}
                      </option>
                    ))}
                  </select>
                  <select
                    className="expense-input"
                    aria-label="Side"
                    value={l.side}
                    onChange={(e) => setLines((ls) => ls.map((x, j) => (j === i ? { ...x, side: e.target.value as 'DEBIT' | 'CREDIT' } : x)))}
                  >
                    <option value="DEBIT">Debit (an asset)</option>
                    <option value="CREDIT">Credit (owed, or equity)</option>
                  </select>
                  <input
                    className="expense-input tabular"
                    aria-label="Amount"
                    inputMode="decimal"
                    value={l.amount}
                    onChange={(e) => setLines((ls) => ls.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))}
                  />
                  <button type="button" className="office-tab pressable" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                    Remove
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="office-tab pressable"
                onClick={() => setLines((ls) => [...ls, { accountId: '', side: 'DEBIT', amount: '' }])}
              >
                Add a line
              </button>
            </fieldset>

            <fieldset className="books-rates">
              <legend>What customers owed</legend>
              <p className="books-note">
                One line per unpaid invoice. Each opens the customer&apos;s credit account too, so their balance and ageing are
                right from the first day. Only customers with a credit account are listed.
              </p>
              {owedIn.map((l, i) => {
                const set = (patch: Partial<ReceivableLine>) => setOwedIn((ls) => ls.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                return (
                  <div key={i} className="books-typed-line">
                    <PartySelect label="Customer" value={l.customerId} parties={d.customers} onChange={(v) => set({ customerId: v })} />
                    <PartySelect label="Location" value={l.locationId} parties={d.locations} onChange={(v) => set({ locationId: v })} />
                    <input className="expense-input tabular" aria-label="Amount owed" inputMode="decimal" value={l.amount}
                      onChange={(e) => set({ amount: e.target.value })} />
                    <label className="tender-field">
                      Was due
                      <input className="expense-input" type="date" value={l.dueDate} onChange={(e) => set({ dueDate: e.target.value })} />
                    </label>
                    <button type="button" className="office-tab pressable" onClick={() => setOwedIn((ls) => ls.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                className="office-tab pressable"
                disabled={d.customers.length === 0}
                onClick={() => setOwedIn((ls) => [...ls, { customerId: '', locationId: at, amount: '', dueDate: asAt }])}
              >
                Add a customer balance
              </button>
            </fieldset>

            <fieldset className="books-rates">
              <legend>What was owed to suppliers</legend>
              <p className="books-note">
                One line per unpaid bill. Each opens as an unpaid supplier invoice, so a payment can be set against it.
              </p>
              {owedOut.map((l, i) => {
                const set = (patch: Partial<PayableLine>) => setOwedOut((ls) => ls.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                return (
                  <div key={i} className="books-typed-line">
                    <PartySelect label="Supplier" value={l.supplierId} parties={d.suppliers} onChange={(v) => set({ supplierId: v })} />
                    <PartySelect label="Location" value={l.locationId} parties={d.locations} onChange={(v) => set({ locationId: v })} />
                    <input className="expense-input" aria-label="Their invoice number" placeholder="Their invoice number"
                      value={l.invoiceRef} onChange={(e) => set({ invoiceRef: e.target.value })} />
                    <label className="tender-field">
                      Dated
                      <input className="expense-input" type="date" value={l.invoiceDate} max={asAt}
                        onChange={(e) => set({ invoiceDate: e.target.value })} />
                    </label>
                    <label className="tender-field">
                      Due
                      <input className="expense-input" type="date" value={l.dueDate} min={l.invoiceDate}
                        onChange={(e) => set({ dueDate: e.target.value })} />
                    </label>
                    <input className="expense-input tabular" aria-label="Amount owed to the supplier" inputMode="decimal" value={l.amount}
                      onChange={(e) => set({ amount: e.target.value })} />
                    <button type="button" className="office-tab pressable" onClick={() => setOwedOut((ls) => ls.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                className="office-tab pressable"
                disabled={d.suppliers.length === 0}
                onClick={() => setOwedOut((ls) => [...ls, { supplierId: '', locationId: at, invoiceRef: '', invoiceDate: asAt, dueDate: asAt, amount: '' }])}
              >
                Add a supplier balance
              </button>
            </fieldset>

            <div className="expense-form-grid">
              <label className="tender-field">
                Stated capital
                <input className="expense-input tabular" inputMode="decimal" value={capital} onChange={(e) => setCapital(e.target.value)} />
              </label>
              <label className="tender-field">
                Retained earnings
                <span className="books-typed-line">
                  <select className="expense-input" aria-label="Profit or loss" value={reSign} onChange={(e) => setReSign(e.target.value as 'PROFIT' | 'LOSS')}>
                    <option value="PROFIT">Accumulated profit</option>
                    <option value="LOSS">Accumulated loss</option>
                  </select>
                  <input className="expense-input tabular" inputMode="decimal" value={re} onChange={(e) => setRe(e.target.value)} />
                </span>
              </label>
            </div>

            {difference !== null && difference !== 0n ? (
              <p className="books-attn" role="status">
                It does not agree: assets less liabilities less capital differ from the retained earnings you typed by{' '}
                <Money amount={difference} />. Find the difference — it is never filled in.
              </p>
            ) : null}
            {difference === 0n ? <p className="books-ok" role="status">It agrees.</p> : null}
            <Refused text={write.failure} />
            <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
              {write.busy ? 'Recording…' : 'Record the opening position'}
            </button>
          </form>
        );
      }}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Supplier invoice — pre-filled from goods receipts
// ---------------------------------------------------------------------------

function SupplierInvoicePanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const list = useApiQuery(() => fetchSupplierInvoiceDraft(null, apiOptions), [apiOptions]);
  return (
    <Loading state={list.state} what="Suppliers to invoice" refresh={list.refresh}>
      {(l) => (
        <>
          {l.suppliers.length === 0 && supplierId === null ? (
            <p className="books-note">Every goods receipt is on an invoice already.</p>
          ) : (
            <label className="tender-field">
              Supplier
              <select className="expense-input" value={supplierId ?? ''} onChange={(e) => setSupplierId(e.target.value === '' ? null : e.target.value)}>
                <option value="">Choose a supplier…</option>
                {l.suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} — {s.uninvoicedReceipts} receipt(s) not yet invoiced
                  </option>
                ))}
              </select>
            </label>
          )}
          {l.directReceipts > 0 ? (
            <p className="books-note">
              {l.directReceipts} receipt(s) were recorded on the stock ledger without a supplier. Choose the supplier whose
              invoice covers them, and tick them on the invoice.
            </p>
          ) : null}
          {supplierId === null ? null : (
            <SupplierInvoiceForm
              key={supplierId}
              supplierId={supplierId}
              apiOptions={apiOptions}
              onDone={list.refresh}
            />
          )}
        </>
      )}
    </Loading>
  );
}

function SupplierInvoiceForm({
  supplierId,
  apiOptions,
  onDone,
}: {
  readonly supplierId: string;
  readonly apiOptions: ApiCallOptions;
  readonly onDone: () => void;
}): ReactNode {
  const draft = useApiQuery(() => fetchSupplierInvoiceDraft(supplierId, apiOptions), [apiOptions, supplierId]);
  const spec = useCurrencySpec();
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  // Receipts recorded without a supplier start unticked: nothing says they are this supplier's.
  const [pickedDirect, setPickedDirect] = useState<ReadonlySet<string>>(new Set());
  const [invoiceRef, setInvoiceRef] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(localToday);
  const [total, setTotal] = useState<string | null>(null);
  const [taxDiffers, setTaxDiffers] = useState(false);
  const [taxCode, setTaxCode] = useState('');
  const [taxAmount, setTaxAmount] = useState('');
  const write = useWrite(() => {
    draft.refresh();
    onDone();
  });

  return (
    <Loading state={draft.state} what="The supplier's receipts" refresh={draft.refresh}>
      {(d) => {
        if (write.done !== null) {
          return (
            <>
              <PostingNote posting={write.done.posting} />
              <button type="button" className="office-tab pressable" onClick={write.reset}>Record another invoice</button>
            </>
          );
        }
        if (d.supplier === null || (d.receipts.length === 0 && d.unbilledDirectReceipts.length === 0)) {
          return <p className="books-note">No receipts from this supplier wait for an invoice.</p>;
        }
        const chosen = picked ?? new Set(d.receipts.map((r) => r.id));
        const sel = d.receipts.filter((r) => chosen.has(r.id));
        const selDirect = d.unbilledDirectReceipts.filter((r) => pickedDirect.has(r.id) && r.grniMinor !== null);
        const owed =
          sel.reduce((a, r) => a + r.grniMinor, 0n) + selDirect.reduce((a, r) => a + (r.grniMinor ?? 0n), 0n);
        const totalText = total ?? format(owed, spec);
        const totalMinor = parseMoneyOrNull(totalText, spec);
        const taxMinor = taxDiffers ? parseMoneyOrNull(taxAmount, spec) : null;
        const due = addDays(invoiceDate, d.supplier.paymentTermsDays);
        const location = sel[0]?.locationId ?? selDirect[0]?.locationId ?? null;
        const ready =
          sel.length + selDirect.length > 0 && location !== null && invoiceRef.trim() !== '' && totalMinor !== null && totalMinor > 0n &&
          (!taxDiffers || (taxCode !== '' && taxMinor !== null && taxMinor > 0n));

        return (
          <form
            className="books-record-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!ready || location === null || totalMinor === null) return;
              void write.run((key) =>
                recordSupplierInvoice(
                  {
                    idempotencyKey: key,
                    supplierId,
                    invoiceRef: invoiceRef.trim(),
                    invoiceDate,
                    totalMinor: totalMinor.toString(),
                    receiptIds: sel.map((r) => r.id),
                    ...(selDirect.length > 0 ? { movementIds: selDirect.map((r) => r.id) } : {}),
                    locationId: location,
                    ...(taxDiffers && taxMinor !== null ? { taxes: [{ taxCode, taxMinor: taxMinor.toString() }] } : {}),
                  },
                  apiOptions,
                ),
              );
            }}
          >
            <fieldset className="books-rates">
              <legend>Receipts this invoice bills</legend>
              {d.receipts.map((r) => (
                <label key={r.id} className="books-check">
                  <input
                    type="checkbox"
                    checked={chosen.has(r.id)}
                    onChange={(e) => {
                      const next = new Set(chosen);
                      if (e.target.checked) next.add(r.id);
                      else next.delete(r.id);
                      setPicked(next);
                      setTotal(null);
                    }}
                  />
                  {r.businessDate}
                  {r.supplierInvoiceRef === null ? '' : ` · their ref ${r.supplierInvoiceRef}`} · <Money amount={r.grniMinor} />
                </label>
              ))}
            </fieldset>
            {d.unbilledDirectReceipts.length === 0 ? null : (
              <fieldset className="books-rates">
                <legend>Received without a supplier</legend>
                <p className="expense-form-hint">
                  Stock recorded as received on the stock ledger, with no goods receipt. Tick what this invoice covers.
                </p>
                {d.unbilledDirectReceipts.map((r) => (
                  <label key={r.id} className="books-check">
                    <input
                      type="checkbox"
                      disabled={r.grniMinor === null}
                      checked={pickedDirect.has(r.id)}
                      onChange={(e) => {
                        const next = new Set(pickedDirect);
                        if (e.target.checked) next.add(r.id);
                        else next.delete(r.id);
                        setPickedDirect(next);
                        setTotal(null);
                      }}
                    />
                    {r.businessDate} · {r.productName} × {formatQtyScaled(r.qty, r.qtyScale)} ·{' '}
                    {r.grniMinor === null ? (
                      'no cost yet — it can be billed once the books value it at the average cost'
                    ) : (
                      <Money amount={r.grniMinor} />
                    )}
                  </label>
                ))}
              </fieldset>
            )}
            <div className="expense-form-grid">
              <label className="tender-field">
                Invoice number
                <input className="expense-input" value={invoiceRef} maxLength={80} onChange={(e) => setInvoiceRef(e.target.value)} />
              </label>
              <label className="tender-field">
                Invoice date
                <input className="expense-input" aria-label="Invoice date" type="date" value={invoiceDate} onChange={(e) => e.target.value !== '' && setInvoiceDate(e.target.value)} />
                <span className="expense-form-hint">
                  Due {due} — {d.supplier.paymentTermsDays} days on this supplier's terms.
                </span>
              </label>
            </div>
            <label className="tender-field">
              Invoice total
              <input
                className="expense-input tabular"
                aria-label="Invoice total"
                inputMode="decimal"
                value={totalText}
                aria-invalid={totalMinor === null}
                onChange={(e) => setTotal(e.target.value)}
              />
              <span className="expense-form-hint">
                The receipts come to <Money amount={owed} />.
                {totalMinor !== null && totalMinor !== owed && !taxDiffers ? ' A different total is booked as a purchase price variance.' : ''}
              </span>
            </label>
            <label className="books-check">
              <input type="checkbox" checked={taxDiffers} onChange={(e) => setTaxDiffers(e.target.checked)} />
              The tax on the invoice differs from what the receipts recorded
            </label>
            {taxDiffers ? (
              <div className="expense-form-grid">
                <label className="tender-field">
                  Tax code
                  <select className="expense-input" value={taxCode} onChange={(e) => setTaxCode(e.target.value)}>
                    <option value="">Choose…</option>
                    {d.taxCodes.map((t) => (
                      <option key={t.code} value={t.code}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="tender-field">
                  Tax on the invoice
                  <input className="expense-input tabular" inputMode="decimal" value={taxAmount} onChange={(e) => setTaxAmount(e.target.value)} />
                </label>
              </div>
            ) : null}
            <Refused text={write.failure} />
            <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
              {write.busy ? 'Recording…' : 'Record the invoice'}
            </button>
          </form>
        );
      }}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Landed costs — freight, duty, clearing
// ---------------------------------------------------------------------------

const LANDED_KINDS = [
  ['FREIGHT', 'Freight'],
  ['DUTY', 'Duty'],
  ['CLEARING', 'Clearing'],
  ['OTHER', 'Other'],
] as const;

function LandedCostPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const list = useApiQuery(() => fetchLandedCostDraft(null, apiOptions), [apiOptions]);
  // An <option> holds text only, so the amount is formatted here, not by <Money>.
  const money = useCurrencySpec();
  return (
    <Loading state={list.state} what="Recent goods receipts" refresh={list.refresh}>
      {(l) => (
        <>
          <label className="tender-field">
            Goods receipt
            <select className="expense-input" value={receiptId ?? ''} onChange={(e) => setReceiptId(e.target.value === '' ? null : e.target.value)}>
              <option value="">Choose a receipt…</option>
              {l.receipts.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.businessDate} · {r.supplierName} · {format(r.netMinor, money)}
                </option>
              ))}
            </select>
          </label>
          {receiptId === null ? null : <LandedCostForm key={receiptId} receiptId={receiptId} apiOptions={apiOptions} onDone={list.refresh} />}
        </>
      )}
    </Loading>
  );
}

function LandedCostForm({
  receiptId,
  apiOptions,
  onDone,
}: {
  readonly receiptId: string;
  readonly apiOptions: ApiCallOptions;
  readonly onDone: () => void;
}): ReactNode {
  const draft = useApiQuery(() => fetchLandedCostDraft(receiptId, apiOptions), [apiOptions, receiptId]);
  const money = useCurrencySpec();
  const [kind, setKind] = useState<(typeof LANDED_KINDS)[number][0]>('FREIGHT');
  const [amount, setAmount] = useState<string | null>(null);
  const [incurredOn, setIncurredOn] = useState(localToday);
  const [reference, setReference] = useState('');
  const write = useWrite(() => {
    draft.refresh();
    onDone();
  });

  return (
    <Loading state={draft.state} what="The receipt" refresh={draft.refresh}>
      {(d) => {
        const r = d.receipt;
        if (r === null) return null;
        const suggested = kind === 'FREIGHT' && r.suggestedFreightMinor > 0n ? format(r.suggestedFreightMinor, money) : '';
        const text = amount ?? suggested;
        const minor = parseMoneyOrNull(text, money);
        const ready = minor !== null && minor > 0n && incurredOn >= r.businessDate;
        return (
          <form
            className="books-record-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!ready || minor === null) return;
              void write.run((key) =>
                recordLandedCost(
                  {
                    idempotencyKey: key, goodsReceiptId: receiptId, kind, amountMinor: minor.toString(), incurredOn,
                    ...(reference.trim() === '' ? {} : { reference: reference.trim() }),
                  },
                  apiOptions,
                ),
              );
            }}
          >
            <p className="books-note">
              Received {r.businessDate}: {r.lineCount} line(s) worth <Money amount={r.netMinor} />. The cost is split across
              them by value and added to their stock cost.
            </p>
            {r.landed.length > 0 ? (
              <p className="books-note">
                Already added: {r.landed.map((x) => `${x.kind.toLowerCase()} ${format(x.amountMinor, money)} (${x.incurredOn})`).join(' · ')}
              </p>
            ) : null}
            {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
            <div className="expense-form-grid">
              <label className="tender-field">
                What it is
                <select className="expense-input" value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setAmount(null); }}>
                  {LANDED_KINDS.map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="tender-field">
                Amount
                <input className="expense-input tabular" aria-label="Amount" inputMode="decimal" value={text} onChange={(e) => setAmount(e.target.value)} />
                {kind === 'FREIGHT' && r.suggestedFreightMinor > 0n ? (
                  <span className="expense-form-hint">Suggested from the purchase order's delivery charge.</span>
                ) : null}
              </label>
            </div>
            <div className="expense-form-grid">
              <label className="tender-field">
                Date incurred
                <input className="expense-input" type="date" value={incurredOn} min={r.businessDate} onChange={(e) => e.target.value !== '' && setIncurredOn(e.target.value)} />
              </label>
              <label className="tender-field">
                Reference <span className="expense-form-optional">(optional)</span>
                <input className="expense-input" value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} />
              </label>
            </div>
            <Refused text={write.failure} />
            <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
              {write.busy ? 'Recording…' : 'Add to the stock cost'}
            </button>
          </form>
        );
      }}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Payroll payments — the amount is what the posted payroll journal owes
// ---------------------------------------------------------------------------

const LIABILITY_TEXT: Record<string, string> = {
  NET_PAY: 'Net pay to staff',
  EMPLOYEE_TAX: 'Employee income tax',
  SOCIAL_SECURITY: 'Social security (employee and employer)',
  OTHER_DEDUCTIONS: 'Other deductions',
};

function PayrollPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const owed = useApiQuery(() => fetchPayrollOwed(apiOptions), [apiOptions]);
  const [paying, setPaying] = useState<{ periodId: string; liability: string } | null>(null);
  return (
    <Loading state={owed.state} what="What payroll owes" refresh={owed.refresh}>
      {(o) =>
        o.periods.length === 0 ? (
          <p className="books-note">No pay period's payroll journal is posted yet.</p>
        ) : (
          <>
            <p className="books-note">
              The amounts are the bureau's figures from the posted payroll journal. Nothing here calculates a deduction.
            </p>
            <table className="books-table">
              <thead>
                <tr>
                  <th>Pay period</th>
                  <th>Owed for</th>
                  <th className="numeric">Amount</th>
                  <th>Paid</th>
                </tr>
              </thead>
              <tbody>
                {o.periods.flatMap((p) =>
                  p.liabilities
                    .filter((l) => l.owedMinor > 0n || l.payment !== null)
                    .map((l) => (
                      <tr key={`${p.id}:${l.liability}`}>
                        <td>{p.code}</td>
                        <td>{LIABILITY_TEXT[l.liability] ?? l.liability}</td>
                        <td className="numeric"><Money amount={l.owedMinor} /></td>
                        <td>
                          {l.payment !== null ? (
                            `${l.payment.paidOn} · ${l.payment.reference}`
                          ) : (
                            <button type="button" className="office-tab pressable" onClick={() => setPaying({ periodId: p.id, liability: l.liability })}>
                              Record payment
                            </button>
                          )}
                        </td>
                      </tr>
                    )),
                )}
              </tbody>
            </table>
            {paying !== null && o.rootLocationId !== null ? (
              <PaymentForm
                key={`${paying.periodId}:${paying.liability}`}
                title={`Pay ${LIABILITY_TEXT[paying.liability] ?? paying.liability}`}
                onSubmit={(fields, key) =>
                  recordPayrollPayment(
                    {
                      idempotencyKey: key, payPeriodId: paying.periodId,
                      liability: paying.liability as 'NET_PAY', locationId: o.rootLocationId!, ...fields,
                    },
                    apiOptions,
                  )
                }
                onDone={() => {
                  setPaying(null);
                  owed.refresh();
                }}
              />
            ) : null}
          </>
        )
      }
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Sales tax settlement — the system proposes the net
// ---------------------------------------------------------------------------

function TaxPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const [through, setThrough] = useState(localToday);
  const proposal = useApiQuery(() => fetchTaxProposal(through, apiOptions), [apiOptions, through]);
  const money = useCurrencySpec();
  const [differs, setDiffers] = useState(false);
  const [filed, setFiled] = useState('');
  const filedMinor = differs ? parseMoneyOrNull(filed, money) : null;

  return (
    <>
      <label className="tender-field">
        Settle tax through
        <input className="expense-input" type="date" value={through} onChange={(e) => e.target.value !== '' && setThrough(e.target.value)} />
      </label>
      <Loading state={proposal.state} what="The tax proposal" refresh={proposal.refresh}>
        {(p) => (
          <>
            <dl className="books-totals">
              {p.lastThroughDate !== null ? (
                <>
                  <dt>Last settled through</dt>
                  <dd>{p.lastThroughDate}</dd>
                </>
              ) : null}
              <dt>Output tax on sales</dt>
              <dd><Money amount={p.outputMinor} /></dd>
              <dt>Less input tax on purchases</dt>
              <dd><Money amount={p.inputMinor} /></dd>
              <dt>Net payable</dt>
              <dd><Money amount={p.netMinor} /></dd>
            </dl>
            {p.netMinor <= 0n ? (
              <p className="books-note">Input tax covers output tax for this range: there is nothing to pay.</p>
            ) : p.rootLocationId === null ? (
              <p className="books-attn">The business needs exactly one top-level location to book the payment at.</p>
            ) : (
              <PaymentForm
                key={`${through}:${p.netMinor.toString()}`}
                title="Record the payment"
                extraReady={!differs || (filedMinor !== null && filedMinor >= 0n)}
                onSubmit={(fields, key) =>
                  recordTaxSettlement(
                    {
                      idempotencyKey: key, throughDate: through, expectedNetMinor: p.netMinor.toString(),
                      locationId: p.rootLocationId!, ...fields,
                      ...(differs && filedMinor !== null ? { filedMinor: filedMinor.toString() } : {}),
                    },
                    apiOptions,
                  )
                }
                onDone={proposal.refresh}
              >
                <label className="books-check">
                  <input type="checkbox" checked={differs} onChange={(e) => setDiffers(e.target.checked)} />
                  The return filed a different amount
                </label>
                {differs ? (
                  <label className="tender-field">
                    Amount filed and paid
                    <input className="expense-input tabular" aria-label="Amount filed and paid" inputMode="decimal" value={filed} onChange={(e) => setFiled(e.target.value)} />
                    {filedMinor !== null ? (
                      <span className="expense-form-hint">
                        A difference of <Money amount={filedMinor - p.netMinor} /> is booked to sales tax settlement differences.
                      </span>
                    ) : null}
                  </label>
                ) : null}
              </PaymentForm>
            )}
          </>
        )}
      </Loading>
    </>
  );
}

// ---------------------------------------------------------------------------
// The credit-loss allowance
// ---------------------------------------------------------------------------

function AllowancePanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const [asAt, setAsAt] = useState(localToday);
  const preview = useApiQuery(() => fetchAllowancePreview(asAt, apiOptions), [apiOptions, asAt]);
  const write = useWrite(preview.refresh);
  return (
    <>
      <label className="tender-field">
        As at
        <input className="expense-input" type="date" value={asAt} onChange={(e) => e.target.value !== '' && setAsAt(e.target.value)} />
      </label>
      <Loading state={preview.state} what="The allowance" refresh={preview.refresh}>
        {(p) => (
          <>
            {p.reason === 'NO_RATES' ? (
              <p className="books-attn">No credit-loss rates are set. Propose them in the accounting policy.</p>
            ) : null}
            {p.reason === 'RATES_UNCONFIRMED' ? (
              <p className="books-attn">The rates are proposed but not confirmed by the accountant, so the allowance cannot run yet.</p>
            ) : null}
            {p.bands.length > 0 ? (
              <table className="books-table">
                <thead>
                  <tr>
                    <th>Owed by customers</th>
                    <th className="numeric">Outstanding</th>
                    <th className="numeric">Held</th>
                  </tr>
                </thead>
                <tbody>
                  {p.bands.map((b) => (
                    <tr key={b.label}>
                      <td>{b.label === 'current' ? 'Not yet due' : `${b.label} days overdue`}</td>
                      <td className="numeric"><Money amount={b.outstandingMinor} /></td>
                      <td className="numeric">{bpToPercent(b.rateBp)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            <dl className="books-totals">
              <dt>Allowance now held{p.lastAsAt === null ? '' : ` (as at ${p.lastAsAt})`}</dt>
              <dd><Money amount={p.currentMinor} /></dd>
              {p.requiredMinor !== null ? (
                <>
                  <dt>Required by the rates</dt>
                  <dd><Money amount={p.requiredMinor} /></dd>
                </>
              ) : null}
              {p.deltaMinor !== null ? (
                <>
                  <dt>{p.deltaMinor >= 0n ? 'Increase, charged as an expense' : 'Release, credited back'}</dt>
                  <dd><Money amount={p.deltaMinor < 0n ? -p.deltaMinor : p.deltaMinor} /></dd>
                </>
              ) : null}
            </dl>
            {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
            <Refused text={write.failure} />
            {p.inForce && p.requiredMinor !== null && p.deltaMinor !== null && p.deltaMinor !== 0n ? (
              <button
                type="button"
                className="office-btn pressable"
                disabled={write.busy}
                onClick={() =>
                  void write.run((key) =>
                    runAllowance({ idempotencyKey: key, asAt, expectedRequiredMinor: p.requiredMinor!.toString() }, apiOptions),
                  )
                }
              >
                {write.busy ? 'Recording…' : 'Bring the allowance up to date'}
              </button>
            ) : null}
          </>
        )}
      </Loading>
    </>
  );
}

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

export function BooksRecords({
  apiOptions,
  permissions,
}: {
  readonly apiOptions: ApiCallOptions;
  readonly permissions?: PermissionsState | undefined;
}): ReactNode {
  const can = (code: string): boolean => permissions !== undefined && holdsCapability(permissions, code);
  const record = can(CAPABILITY.booksRecord);
  const confirm = can(CAPABILITY.booksPolicyConfirm);
  const manage = can(CAPABILITY.booksSettingsManage);
  const journal = can(CAPABILITY.booksJournalPost);

  return (
    <div className="books-records">
      <p className="books-note">
        Documents the ledger mostly works out for itself. Each is filled in from what the system already holds; you add
        only what it cannot know. Each posts to the ledger as soon as it is recorded.
      </p>
      <Panel title="Chart of accounts" summary="The accounts, the statement line each is shown on, and the accountant's approval.">
        {() => <ChartPanel apiOptions={apiOptions} canApprove={confirm} />}
      </Panel>
      <Panel title="Accounting policy" summary="Stock costing, landed-cost split and credit-loss rates — proposed, then confirmed.">
        {() => <PolicyPanel apiOptions={apiOptions} canPropose={manage} canConfirm={confirm} />}
      </Panel>
      {record ? (
        <>
          <Panel title="Opening position" summary="Stock, cash, capital, assets, loans, customers and suppliers on the day the books open.">
            {() => <OpeningPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Supplier invoice" summary="Bill goods already received; the due date follows the supplier's terms.">
            {() => <SupplierInvoicePanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Freight, duty and clearing" summary="Add the cost of landing goods to the stock they arrived with.">
            {() => <LandedCostPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Payroll payments" summary="Pay what the posted payroll journal owes.">
            {() => <PayrollPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Sales tax settlement" summary="The system proposes the net; you record what was filed and paid.">
            {() => <TaxPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Credit-loss allowance" summary="Hold back a share of what customers owe, by how overdue it is.">
            {() => <AllowancePanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Supplier payment" summary="Pay invoices and landed costs; every payment is set against bills.">
            {() => <SupplierPaymentPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Debit note" summary="Credit goods the yard sent back against the invoice they came on.">
            {() => <PurchaseReturnPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Fixed assets" summary="The register, monthly depreciation, and disposals.">
            {() => <AssetRegisterPanel apiOptions={apiOptions} canSetClasses={confirm} />}
          </Panel>
          <Panel title="Loans" summary="Money borrowed, the lender's schedule, and repayments.">
            {() => <LoansPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Capital and dividends" summary="Capital put in, dividends declared and paid.">
            {() => <EquityPanel apiOptions={apiOptions} />}
          </Panel>
          <Panel title="Income tax" summary="The accountant's charge for the year, and payments against it.">
            {() => <IncomeTaxPanel apiOptions={apiOptions} canProvide={journal} />}
          </Panel>
          {journal ? (
            <>
              <Panel title="Stock write-down" summary="The accountant's write-down of stock to what it will fetch.">
                {() => <WriteDownPanel apiOptions={apiOptions} />}
              </Panel>
              <Panel title="Manual journal" summary="The accountant's own entries — balanced, with a reason.">
                {() => <ManualJournalPanel apiOptions={apiOptions} />}
              </Panel>
            </>
          ) : null}
        </>
      ) : (
        <p className="books-note">Recording these documents needs the books-recording permission (Accounts, in the template).</p>
      )}
    </div>
  );
}
