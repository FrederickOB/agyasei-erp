/**
 * ACCOUNTING RECORDS, GROUP C — the documents only a person can supply.
 *
 * Supplier payments, debit notes, the asset register, loans, capital and
 * dividends, manual journals, and the accountant's write-down and income-tax
 * figures. The same four rules as Group B (see BooksRecords.tsx): the server
 * is the authority, nothing is forced to balance, the accountant's acts are
 * visible as such, and every form keeps its idempotency key across retries.
 *
 * NEVER A RATE. Interest is typed from the lender's statement, income tax is
 * the accountant's one figure, the write-down is the accountant's figure. No
 * form here computes a statutory amount (CLAUDE.md §2.4, §2.5).
 */
import { useState, type ReactNode } from 'react';
import { format } from '@erp/money';
import {
  createAssetClass,
  disposeFixedAsset,
  fetchAssetRegister,
  fetchDepreciationPreview,
  fetchEquityEvents,
  fetchIncomeTaxState,
  fetchLoans,
  fetchManualJournals,
  fetchPurchaseReturnDraft,
  fetchSupplierPaymentDraft,
  fetchWriteDownState,
  postManualJournal,
  recordEquityEvent,
  recordFixedAsset,
  recordIncomeTaxPayment,
  recordIncomeTaxProvision,
  recordInventoryWriteDown,
  recordLoan,
  recordLoanRepayment,
  recordPurchaseReturn,
  recordSupplierPayment,
  runDepreciation,
  type AssetRegister,
  type JournalAccount,
  type ListedPosting,
} from '../../data/api/books';
import type { ApiCallOptions } from '../../data/api/client';
import { useApiQuery } from '../../data/api/use-api-query';
import { useCurrencySpec } from '../../money/CurrencyContext';
import { Money } from '../../money/Money';
import { parseMoneyOrNull } from '../../money/parse-input';
import { Loading, PaidFromSelect, PaymentForm, PostingNote, Refused, localToday, useWrite, type PaidFrom } from './records-kit';

/** The last day of `date`'s month. */
export function monthEndOf(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${date.slice(0, 7)}-${String(last).padStart(2, '0')}`;
}

/** The previous month end — the usual date to run depreciation through. */
export function previousMonthEnd(today: string): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const d = new Date(Date.UTC(y, m - 1, 0));
  return d.toISOString().slice(0, 10);
}

const POSTING_TEXT: Record<ListedPosting, string> = { posted: 'posted', exception: 'waiting to post', pending: 'not posted yet' };

/** A money input that keeps its text and tells the caller the parsed value. */
function MoneyField({
  label,
  value,
  onChange,
  hint,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (v: string) => void;
  readonly hint?: string;
}): ReactNode {
  return (
    <label className="tender-field">
      {label}
      <input className="expense-input tabular" aria-label={label} inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
      {hint === undefined ? null : <span className="expense-form-hint">{hint}</span>}
    </label>
  );
}

function accountLabel(a: JournalAccount): string {
  return `${a.code} ${a.name}`;
}

// ---------------------------------------------------------------------------
// Supplier payments — always set against bills
// ---------------------------------------------------------------------------

export function SupplierPaymentPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const draft = useApiQuery(() => fetchSupplierPaymentDraft(supplierId, apiOptions), [apiOptions, supplierId]);
  const money = useCurrencySpec();
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [payee, setPayee] = useState('');
  const [form, setForm] = useState(0);
  return (
    <Loading state={draft.state} what="Open supplier bills" refresh={draft.refresh}>
      {(d) => {
        const parsed = (id: string): bigint | null => {
          const t = amounts[id];
          return t === undefined || t.trim() === '' ? 0n : parseMoneyOrNull(t, money);
        };
        const allocs = [
          ...d.invoices.map((i) => ({ id: i.id, invoice: true, owed: i.outstandingMinor, amount: parsed(i.id) })),
          ...d.landedCosts.map((l) => ({ id: l.id, invoice: false, owed: l.outstandingMinor, amount: parsed(l.id) })),
        ];
        const bad = allocs.some((a) => a.amount === null || a.amount < 0n || a.amount > a.owed);
        const chosen = allocs.filter((a) => a.amount !== null && a.amount > 0n);
        const total = chosen.reduce((s, a) => s + (a.amount ?? 0n), 0n);
        const who = supplierId !== null || payee.trim() !== '';
        const root = d.rootLocationId;
        return (
          <>
            <label className="tender-field">
              Supplier
              <select
                className="expense-input"
                value={supplierId ?? ''}
                onChange={(e) => { setSupplierId(e.target.value === '' ? null : e.target.value); setAmounts({}); }}
              >
                <option value="">No supplier — landed costs only</option>
                {d.suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · {format(s.openMinor, money)} open
                  </option>
                ))}
              </select>
            </label>
            {supplierId === null ? (
              <label className="tender-field">
                Paid to
                <input className="expense-input" aria-label="Paid to" value={payee} maxLength={120} placeholder="Haulier, clearing agent…" onChange={(e) => setPayee(e.target.value)} />
              </label>
            ) : null}
            {root === null ? (
              <p className="books-attn">The business needs one top-level location to book payments at.</p>
            ) : (
              <PaymentForm
                key={form}
                title="Pay against bills"
                extraReady={!bad && total > 0n && who}
                onDone={() => { setAmounts({}); draft.refresh(); }}
                onSubmit={(f, key) =>
                  recordSupplierPayment(
                    {
                      idempotencyKey: key, paidOn: f.paidOn, paidFrom: f.paidFrom, reference: f.reference, locationId: root,
                      ...(supplierId === null ? { payee: payee.trim() } : { supplierId }),
                      allocations: chosen.map((a) => (a.invoice
                        ? { invoiceId: a.id, amountMinor: (a.amount ?? 0n).toString() }
                        : { landedCostId: a.id, amountMinor: (a.amount ?? 0n).toString() })),
                    },
                    apiOptions,
                  ).then((r) => { if (r.ok) setForm((n) => n + 1); return r; })
                }
              >
                {d.invoices.length === 0 && d.landedCosts.length === 0 ? (
                  <p className="books-note">Nothing is waiting to be paid{supplierId === null ? '' : ' to this supplier'}.</p>
                ) : null}
                {d.invoices.map((i) => (
                  <div key={i.id} className="expense-form-grid">
                    <p className="books-note">
                      Invoice {i.invoiceRef} · {i.invoiceDate}{i.dueDate === null ? '' : ` · due ${i.dueDate}`} · <Money amount={i.outstandingMinor} /> outstanding
                    </p>
                    <MoneyField
                      label={`Pay on ${i.invoiceRef}`}
                      value={amounts[i.id] ?? ''}
                      onChange={(v) => setAmounts((a) => ({ ...a, [i.id]: v }))}
                    />
                  </div>
                ))}
                {d.landedCosts.map((l) => (
                  <div key={l.id} className="expense-form-grid">
                    <p className="books-note">
                      {l.kind.toLowerCase()} {l.reference ?? ''} {l.payee === null ? '' : `· ${l.payee}`} · {l.incurredOn} · <Money amount={l.outstandingMinor} /> outstanding
                    </p>
                    <MoneyField
                      label={`Pay on ${l.kind.toLowerCase()} of ${l.incurredOn}`}
                      value={amounts[l.id] ?? ''}
                      onChange={(v) => setAmounts((a) => ({ ...a, [l.id]: v }))}
                    />
                  </div>
                ))}
                {bad ? <p className="books-attn">An amount is not a sum of money, or is more than that bill still owes.</p> : null}
                <p className="books-note">Paying <Money amount={total} /> in all. A payment is always set against bills — there is no unallocated balance.</p>
              </PaymentForm>
            )}
          </>
        );
      }}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Debit notes — goods the yard already sent back
// ---------------------------------------------------------------------------

export function PurchaseReturnPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const suppliers = useApiQuery(() => fetchSupplierPaymentDraft(null, apiOptions), [apiOptions]);
  const [supplierId, setSupplierId] = useState<string | null>(null);
  return (
    <Loading state={suppliers.state} what="Suppliers with open invoices" refresh={suppliers.refresh}>
      {(s) => (
        <>
          <label className="tender-field">
            Supplier
            <select className="expense-input" value={supplierId ?? ''} onChange={(e) => setSupplierId(e.target.value === '' ? null : e.target.value)}>
              <option value="">Choose a supplier…</option>
              {s.suppliers.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          {supplierId === null ? null : <PurchaseReturnForm key={supplierId} supplierId={supplierId} apiOptions={apiOptions} />}
        </>
      )}
    </Loading>
  );
}

function PurchaseReturnForm({ supplierId, apiOptions }: { readonly supplierId: string; readonly apiOptions: ApiCallOptions }): ReactNode {
  const draft = useApiQuery(() => fetchPurchaseReturnDraft(supplierId, apiOptions), [apiOptions, supplierId]);
  const money = useCurrencySpec();
  const [invoiceId, setInvoiceId] = useState('');
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [noteRef, setNoteRef] = useState('');
  const [returnDate, setReturnDate] = useState(localToday);
  const [total, setTotal] = useState('');
  const [taxCode, setTaxCode] = useState('');
  const [tax, setTax] = useState('');
  const write = useWrite(() => { draft.refresh(); setPicked([]); });
  return (
    <Loading state={draft.state} what="Returned stock" refresh={draft.refresh}>
      {(d) => {
        const at = d.returns.find((r) => r.movementId === picked[0])?.locationId ?? null;
        const totalMinor = parseMoneyOrNull(total, money);
        const taxMinor = tax.trim() === '' ? 0n : parseMoneyOrNull(tax, money);
        const ready = invoiceId !== '' && picked.length > 0 && noteRef.trim() !== '' && totalMinor !== null && totalMinor > 0n
          && taxMinor !== null && (taxMinor === 0n || taxCode !== '') && at !== null;
        if (d.returns.length === 0) return <p className="books-note">No returned stock is waiting for a debit note.</p>;
        return (
          <form
            className="books-record-form"
            aria-label="Debit note"
            onSubmit={(e) => {
              e.preventDefault();
              if (!ready || totalMinor === null || taxMinor === null || at === null) return;
              void write.run((key) =>
                recordPurchaseReturn(
                  {
                    idempotencyKey: key, supplierId, invoiceId, movementIds: [...picked], noteRef: noteRef.trim(), returnDate,
                    totalMinor: totalMinor.toString(), locationId: at,
                    taxes: taxMinor > 0n ? [{ taxCode, taxMinor: taxMinor.toString() }] : [],
                  },
                  apiOptions,
                ),
              );
            }}
          >
            {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
            <fieldset className="books-rates">
              <legend>Stock sent back (one location per note)</legend>
              {d.returns.map((r) => (
                <label key={r.movementId} className="books-check">
                  <input
                    type="checkbox"
                    checked={picked.includes(r.movementId)}
                    disabled={at !== null && r.locationId !== at}
                    onChange={(e) => setPicked((p) => (e.target.checked ? [...p, r.movementId] : p.filter((x) => x !== r.movementId)))}
                  />
                  {r.businessDate} · {r.productName}
                </label>
              ))}
            </fieldset>
            <label className="tender-field">
              Invoice it reduces
              <select className="expense-input" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)}>
                <option value="">Choose an invoice…</option>
                {d.invoices.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.invoiceRef} · {format(i.outstandingMinor, money)} outstanding
                  </option>
                ))}
              </select>
            </label>
            <div className="expense-form-grid">
              <label className="tender-field">
                Debit note number
                <input className="expense-input" value={noteRef} maxLength={80} onChange={(e) => setNoteRef(e.target.value)} />
              </label>
              <label className="tender-field">
                Date
                <input className="expense-input" type="date" value={returnDate} onChange={(e) => e.target.value !== '' && setReturnDate(e.target.value)} />
              </label>
            </div>
            <div className="expense-form-grid">
              <MoneyField label="Note total, tax included" value={total} onChange={setTotal} />
              <label className="tender-field">
                Tax code <span className="expense-form-optional">(if the note shows tax)</span>
                <select className="expense-input" aria-label="Tax code" value={taxCode} onChange={(e) => setTaxCode(e.target.value)}>
                  <option value="">None</option>
                  {d.taxCodes.map((t) => (
                    <option key={t.code} value={t.code}>
                      {t.code}
                    </option>
                  ))}
                </select>
              </label>
              <MoneyField label="Tax on the note" value={tax} onChange={setTax} />
            </div>
            <Refused text={write.failure} />
            <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
              {write.busy ? 'Recording…' : 'Record the debit note'}
            </button>
          </form>
        );
      }}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// The asset register
// ---------------------------------------------------------------------------

export function AssetRegisterPanel({ apiOptions, canSetClasses }: { readonly apiOptions: ApiCallOptions; readonly canSetClasses: boolean }): ReactNode {
  const reg = useApiQuery(() => fetchAssetRegister(apiOptions), [apiOptions]);
  return (
    <Loading state={reg.state} what="The asset register" refresh={reg.refresh}>
      {(r) => (
        <>
          {r.assets.length === 0 ? (
            <p className="books-note">No assets on the register yet.</p>
          ) : (
            <table className="books-table">
              <thead>
                <tr><th>Tag</th><th>Asset</th><th>Cost</th><th>Depreciated</th><th>Carrying</th><th>State</th></tr>
              </thead>
              <tbody>
                {r.assets.map((a) => (
                  <tr key={a.id}>
                    <td>{a.tag}</td>
                    <td>{a.name}</td>
                    <td className="tabular"><Money amount={a.costMinor} /></td>
                    <td className="tabular"><Money amount={a.accumulatedMinor} /></td>
                    <td className="tabular"><Money amount={a.carryingMinor} /></td>
                    <td>{a.disposedOn === null ? POSTING_TEXT[a.posting] : `disposed ${a.disposedOn}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="books-note">
            Straight line over the useful life, from the month after the asset is ready for use; no part month on disposal.
            {r.lastRunThrough === null ? ' Depreciation has not been run yet.' : ` Depreciation has been run through ${r.lastRunThrough}.`}
          </p>
          {canSetClasses ? <AssetClassForm register={r} apiOptions={apiOptions} onDone={reg.refresh} /> : null}
          {r.classes.length === 0 ? (
            <p className="books-note">An asset class (its accounts and useful life) is set by the accountant before assets are registered.</p>
          ) : (
            <AssetForm register={r} apiOptions={apiOptions} onDone={reg.refresh} />
          )}
          {r.assets.length > 0 ? <DepreciationForm apiOptions={apiOptions} onDone={reg.refresh} /> : null}
          {r.assets.some((a) => a.disposedOn === null) ? <DisposalForm register={r} apiOptions={apiOptions} onDone={reg.refresh} /> : null}
        </>
      )}
    </Loading>
  );
}

function AssetClassForm({ register, apiOptions, onDone }: { readonly register: AssetRegister; readonly apiOptions: ApiCallOptions; readonly onDone: () => void }): ReactNode {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [cost, setCost] = useState('');
  const [accum, setAccum] = useState('');
  const [expense, setExpense] = useState('');
  const [life, setLife] = useState('');
  const write = useWrite(onDone);
  const usable = register.accounts.filter((a) => a.control === null);
  const assets = usable.filter((a) => a.type === 'ASSET');
  const expenses = usable.filter((a) => a.type === 'EXPENSE');
  const months = Number(life);
  const ready = code.trim() !== '' && name.trim() !== '' && cost !== '' && accum !== '' && expense !== '' && cost !== accum
    && Number.isInteger(months) && months >= 1 && months <= 1200;
  const pick = (label: string, value: string, set: (v: string) => void, list: readonly JournalAccount[]): ReactNode => (
    <label className="tender-field">
      {label}
      <select className="expense-input" aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Choose…</option>
        {list.map((a) => (
          <option key={a.id} value={a.id}>{accountLabel(a)}</option>
        ))}
      </select>
    </label>
  );
  return (
    <form
      className="books-record-form"
      aria-label="New asset class"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        void write.run((key) =>
          createAssetClass(
            { idempotencyKey: key, code: code.trim(), name: name.trim(), costAccountId: cost, accumulatedAccountId: accum, expenseAccountId: expense, usefulLifeMonths: months },
            apiOptions,
          ),
        );
      }}
    >
      <h4>New asset class — an accounting policy</h4>
      {write.done !== null ? <p className="books-ok" role="status">Class set.</p> : null}
      <div className="expense-form-grid">
        <label className="tender-field">Code<input className="expense-input" value={code} maxLength={40} onChange={(e) => setCode(e.target.value)} /></label>
        <label className="tender-field">Name<input className="expense-input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
        <label className="tender-field">Useful life (months)<input className="expense-input tabular" inputMode="numeric" value={life} onChange={(e) => setLife(e.target.value)} /></label>
      </div>
      <div className="expense-form-grid">
        {pick('Cost account', cost, setCost, assets)}
        {pick('Accumulated depreciation account', accum, setAccum, assets)}
        {pick('Depreciation charge account', expense, setExpense, expenses)}
      </div>
      <Refused text={write.failure} />
      <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
        {write.busy ? 'Saving…' : 'Set the class'}
      </button>
    </form>
  );
}

const ACQUIRED_CHOICES = [
  ['BANK', 'Paid from the bank'],
  ['MOBILE_MONEY', 'Paid by mobile money'],
  ['CASH', 'Paid in cash'],
  ['OPENING', 'Already held when the books opened'],
] as const;

function AssetForm({ register, apiOptions, onDone }: { readonly register: AssetRegister; readonly apiOptions: ApiCallOptions; readonly onDone: () => void }): ReactNode {
  const money = useCurrencySpec();
  const [classId, setClassId] = useState(register.classes[0]?.id ?? '');
  const [tag, setTag] = useState('');
  const [name, setName] = useState('');
  const [locationId, setLocationId] = useState(register.rootLocationId ?? register.locations[0]?.id ?? '');
  const [acquiredOn, setAcquiredOn] = useState(localToday);
  const [availableOn, setAvailableOn] = useState('');
  const [cost, setCost] = useState('');
  const [residual, setResidual] = useState('');
  const [via, setVia] = useState<(typeof ACQUIRED_CHOICES)[number][0]>('BANK');
  const [opening, setOpening] = useState('');
  const [reference, setReference] = useState('');
  const write = useWrite(onDone);
  const costMinor = parseMoneyOrNull(cost, money);
  const residualMinor = residual.trim() === '' ? 0n : parseMoneyOrNull(residual, money);
  const openingMinor = opening.trim() === '' ? 0n : parseMoneyOrNull(opening, money);
  const ready = classId !== '' && tag.trim() !== '' && name.trim() !== '' && locationId !== '' && costMinor !== null && costMinor > 0n
    && residualMinor !== null && residualMinor < costMinor && openingMinor !== null && (availableOn === '' || availableOn >= acquiredOn);
  const life = register.classes.find((c) => c.id === classId)?.usefulLifeMonths;
  return (
    <form
      className="books-record-form"
      aria-label="Register an asset"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || costMinor === null || residualMinor === null || openingMinor === null) return;
        void write.run((key) =>
          recordFixedAsset(
            {
              idempotencyKey: key, classId, tag: tag.trim(), name: name.trim(), locationId, acquiredOn,
              ...(availableOn === '' ? {} : { availableOn }),
              costMinor: costMinor.toString(), residualMinor: residualMinor.toString(), acquiredVia: via,
              ...(via === 'OPENING' && openingMinor > 0n ? { openingAccumulatedMinor: openingMinor.toString() } : {}),
              ...(reference.trim() === '' ? {} : { reference: reference.trim() }),
            },
            apiOptions,
          ),
        );
      }}
    >
      <h4>Register an asset</h4>
      {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
      <div className="expense-form-grid">
        <label className="tender-field">
          Class
          <select className="expense-input" value={classId} onChange={(e) => setClassId(e.target.value)}>
            {register.classes.map((c) => (<option key={c.id} value={c.id}>{c.code} {c.name}</option>))}
          </select>
          {life === undefined ? null : <span className="expense-form-hint">Useful life {life} months.</span>}
        </label>
        <label className="tender-field">Tag<input className="expense-input" value={tag} maxLength={40} onChange={(e) => setTag(e.target.value)} /></label>
        <label className="tender-field">Description<input className="expense-input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
      </div>
      <div className="expense-form-grid">
        <label className="tender-field">
          Where it is
          <select className="expense-input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
            {register.locations.map((l) => (<option key={l.id} value={l.id}>{l.name}</option>))}
          </select>
        </label>
        <label className="tender-field">Acquired<input className="expense-input" type="date" value={acquiredOn} onChange={(e) => e.target.value !== '' && setAcquiredOn(e.target.value)} /></label>
        <label className="tender-field">
          Ready for use <span className="expense-form-optional">(if later)</span>
          <input className="expense-input" aria-label="Ready for use" type="date" value={availableOn} min={acquiredOn} onChange={(e) => setAvailableOn(e.target.value)} />
        </label>
      </div>
      <div className="expense-form-grid">
        <MoneyField label="Cost" value={cost} onChange={setCost} />
        <MoneyField label="Residual value" value={residual} onChange={setResidual} hint="What it should fetch at the end of its life." />
        <label className="tender-field">
          How it was paid for
          <select className="expense-input" value={via} onChange={(e) => setVia(e.target.value as typeof via)}>
            {ACQUIRED_CHOICES.map(([v, label]) => (<option key={v} value={v}>{label}</option>))}
          </select>
        </label>
      </div>
      {via === 'OPENING' ? (
        <MoneyField
          label="Depreciation before the books opened"
          value={opening}
          onChange={setOpening}
          hint="It is already inside the opening accumulated depreciation; runs charge only what is due beyond it."
        />
      ) : (
        <label className="tender-field">
          Reference <span className="expense-form-optional">(optional)</span>
          <input className="expense-input" aria-label="Reference" value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} />
        </label>
      )}
      <Refused text={write.failure} />
      <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
        {write.busy ? 'Recording…' : 'Register the asset'}
      </button>
    </form>
  );
}

function DepreciationForm({ apiOptions, onDone }: { readonly apiOptions: ApiCallOptions; readonly onDone: () => void }): ReactNode {
  const [through, setThrough] = useState(() => previousMonthEnd(localToday()));
  const preview = useApiQuery(() => fetchDepreciationPreview(through, apiOptions), [apiOptions, through]);
  const write = useWrite(() => { preview.refresh(); onDone(); });
  return (
    <div className="books-record-form" aria-label="Depreciation run" role="group">
      <h4>Run depreciation</h4>
      <label className="tender-field">
        Through the end of
        <input className="expense-input" aria-label="Through" type="month" value={through.slice(0, 7)} onChange={(e) => e.target.value !== '' && setThrough(monthEndOf(`${e.target.value}-01`))} />
      </label>
      {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
      <Loading state={preview.state} what="The depreciation due" refresh={preview.refresh}>
        {(p) => (
          <>
            {p.lines.length === 0 ? (
              <p className="books-note">No asset is due a charge through {p.throughDate}.</p>
            ) : (
              <p className="books-note">
                {p.lines.length} asset(s) through {p.throughDate}: <Money amount={p.totalMinor} /> in all.
              </p>
            )}
            <Refused text={write.failure} />
            <button
              type="button"
              className="office-btn pressable"
              disabled={write.busy || p.lines.length === 0}
              onClick={() => void write.run((key) => runDepreciation({ idempotencyKey: key, throughDate: p.throughDate, expectedTotalMinor: p.totalMinor.toString() }, apiOptions))}
            >
              {write.busy ? 'Running…' : 'Charge it'}
            </button>
          </>
        )}
      </Loading>
    </div>
  );
}

function DisposalForm({ register, apiOptions, onDone }: { readonly register: AssetRegister; readonly apiOptions: ApiCallOptions; readonly onDone: () => void }): ReactNode {
  const money = useCurrencySpec();
  const held = register.assets.filter((a) => a.disposedOn === null);
  const [assetId, setAssetId] = useState(held[0]?.id ?? '');
  const [disposedOn, setDisposedOn] = useState(localToday);
  const [proceeds, setProceeds] = useState('');
  const [into, setInto] = useState<PaidFrom>('BANK');
  const write = useWrite(onDone);
  const asset = held.find((a) => a.id === assetId);
  const proceedsMinor = proceeds.trim() === '' ? 0n : parseMoneyOrNull(proceeds, money);
  const ready = asset !== undefined && proceedsMinor !== null && proceedsMinor >= 0n;
  return (
    <form
      className="books-record-form"
      aria-label="Dispose of an asset"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || proceedsMinor === null) return;
        void write.run((key) =>
          disposeFixedAsset(
            { idempotencyKey: key, assetId, disposedOn, proceedsMinor: proceedsMinor.toString(), ...(proceedsMinor > 0n ? { receivedInto: into } : {}) },
            apiOptions,
          ),
        );
      }}
    >
      <h4>Dispose of an asset</h4>
      {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
      <div className="expense-form-grid">
        <label className="tender-field">
          Asset
          <select className="expense-input" value={assetId} onChange={(e) => setAssetId(e.target.value)}>
            {held.map((a) => (<option key={a.id} value={a.id}>{a.tag} {a.name}</option>))}
          </select>
        </label>
        <label className="tender-field">Date<input className="expense-input" type="date" value={disposedOn} onChange={(e) => e.target.value !== '' && setDisposedOn(e.target.value)} /></label>
        <MoneyField label="Proceeds" value={proceeds} onChange={setProceeds} hint="Blank or zero if scrapped for nothing." />
      </div>
      {proceedsMinor !== null && proceedsMinor > 0n ? (
        <label className="tender-field">
          Received into
          <select className="expense-input" aria-label="Received into" value={into} onChange={(e) => setInto(e.target.value as PaidFrom)}>
            <option value="BANK">Bank</option>
            <option value="MOBILE_MONEY">Mobile money</option>
            <option value="CASH">Cash</option>
          </select>
        </label>
      ) : null}
      {asset === undefined || proceedsMinor === null ? null : (
        <p className="books-note">
          Carrying amount <Money amount={asset.carryingMinor} />; {proceedsMinor >= asset.carryingMinor ? 'a gain of ' : 'a loss of '}
          <Money amount={proceedsMinor >= asset.carryingMinor ? proceedsMinor - asset.carryingMinor : asset.carryingMinor - proceedsMinor} />.
        </p>
      )}
      <Refused text={write.failure} />
      <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
        {write.busy ? 'Recording…' : 'Record the disposal'}
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Loans
// ---------------------------------------------------------------------------

interface ScheduleRow { dueOn: string; principal: string; interest: string }

export function LoansPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const loans = useApiQuery(() => fetchLoans(apiOptions), [apiOptions]);
  const money = useCurrencySpec();
  const [loanId, setLoanId] = useState('');
  const [principal, setPrincipal] = useState('');
  const [interest, setInterest] = useState('');
  return (
    <Loading state={loans.state} what="Loans" refresh={loans.refresh}>
      {(l) => {
        const root = l.rootLocationId;
        const p = principal.trim() === '' ? 0n : parseMoneyOrNull(principal, money);
        const i = interest.trim() === '' ? 0n : parseMoneyOrNull(interest, money);
        const loan = l.loans.find((x) => x.id === loanId);
        const repayReady = loan !== undefined && p !== null && i !== null && p + i > 0n && p <= loan.outstandingMinor;
        return (
          <>
            {l.loans.length === 0 ? <p className="books-note">No loans recorded.</p> : (
              <table className="books-table">
                <thead><tr><th>Lender</th><th>Reference</th><th>Outstanding</th><th>Due within a year</th><th>Interest paid</th></tr></thead>
                <tbody>
                  {l.loans.map((x) => (
                    <tr key={x.id}>
                      <td>{x.lender}</td><td>{x.reference}</td>
                      <td className="tabular"><Money amount={x.outstandingMinor} /></td>
                      <td className="tabular"><Money amount={x.currentPortionMinor} /></td>
                      <td className="tabular"><Money amount={x.interestPaidMinor} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {root === null ? <p className="books-attn">The business needs one top-level location to book loans at.</p> : (
              <>
                <LoanForm rootLocationId={root} apiOptions={apiOptions} onDone={loans.refresh} />
                {l.loans.length > 0 ? (
                  <PaymentForm
                    title="Repayment"
                    extraReady={repayReady}
                    onDone={() => { setPrincipal(''); setInterest(''); loans.refresh(); }}
                    onSubmit={(f, key) =>
                      recordLoanRepayment(
                        {
                          idempotencyKey: key, loanId, paidOn: f.paidOn, paidFrom: f.paidFrom, reference: f.reference, locationId: root,
                          principalMinor: (p ?? 0n).toString(), interestMinor: (i ?? 0n).toString(),
                        },
                        apiOptions,
                      )
                    }
                  >
                    <label className="tender-field">
                      Loan
                      <select className="expense-input" aria-label="Loan" value={loanId} onChange={(e) => setLoanId(e.target.value)}>
                        <option value="">Choose a loan…</option>
                        {l.loans.map((x) => (<option key={x.id} value={x.id}>{x.lender} · {x.reference}</option>))}
                      </select>
                    </label>
                    <div className="expense-form-grid">
                      <MoneyField label="Principal repaid" value={principal} onChange={setPrincipal} />
                      <MoneyField label="Interest" value={interest} onChange={setInterest} hint="As the lender's statement splits it — never worked out from a rate." />
                    </div>
                  </PaymentForm>
                ) : null}
              </>
            )}
          </>
        );
      }}
    </Loading>
  );
}

function LoanForm({ rootLocationId, apiOptions, onDone }: { readonly rootLocationId: string; readonly apiOptions: ApiCallOptions; readonly onDone: () => void }): ReactNode {
  const money = useCurrencySpec();
  const [lender, setLender] = useState('');
  const [reference, setReference] = useState('');
  const [principal, setPrincipal] = useState('');
  const [receivedOn, setReceivedOn] = useState(localToday);
  const [into, setInto] = useState<'BANK' | 'MOBILE_MONEY' | 'CASH' | 'OPENING'>('BANK');
  const [schedule, setSchedule] = useState<readonly ScheduleRow[]>([]);
  const write = useWrite(() => { setSchedule([]); onDone(); });
  const principalMinor = parseMoneyOrNull(principal, money);
  const parsed = schedule.map((s) => ({
    dueOn: s.dueOn,
    principal: s.principal.trim() === '' ? 0n : parseMoneyOrNull(s.principal, money),
    interest: s.interest.trim() === '' ? 0n : parseMoneyOrNull(s.interest, money),
  }));
  const scheduleOk = parsed.every((s) => s.dueOn !== '' && s.principal !== null && s.interest !== null);
  const scheduled = parsed.reduce((a, s) => a + (s.principal ?? 0n), 0n);
  const agrees = schedule.length === 0 || (principalMinor !== null && scheduled === principalMinor);
  const ready = lender.trim() !== '' && reference.trim() !== '' && principalMinor !== null && principalMinor > 0n && scheduleOk && agrees;
  const edit = (n: number, patch: Partial<ScheduleRow>): void =>
    setSchedule((rows) => rows.map((r, i) => (i === n ? { ...r, ...patch } : r)));
  return (
    <form
      className="books-record-form"
      aria-label="New loan"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || principalMinor === null) return;
        void write.run((key) =>
          recordLoan(
            {
              idempotencyKey: key, lender: lender.trim(), reference: reference.trim(), principalMinor: principalMinor.toString(),
              receivedOn, receivedInto: into, locationId: rootLocationId,
              schedule: parsed.map((s) => ({ dueOn: s.dueOn, principalMinor: (s.principal ?? 0n).toString(), interestMinor: (s.interest ?? 0n).toString() })),
            },
            apiOptions,
          ),
        );
      }}
    >
      <h4>New loan</h4>
      {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
      <div className="expense-form-grid">
        <label className="tender-field">Lender<input className="expense-input" value={lender} maxLength={120} onChange={(e) => setLender(e.target.value)} /></label>
        <label className="tender-field">Agreement reference<input className="expense-input" value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} /></label>
        <MoneyField label="Amount borrowed" value={principal} onChange={setPrincipal} />
      </div>
      <div className="expense-form-grid">
        <label className="tender-field">Received<input className="expense-input" type="date" value={receivedOn} onChange={(e) => e.target.value !== '' && setReceivedOn(e.target.value)} /></label>
        <label className="tender-field">
          Received into
          <select className="expense-input" aria-label="Received into" value={into} onChange={(e) => setInto(e.target.value as typeof into)}>
            <option value="BANK">Bank</option>
            <option value="MOBILE_MONEY">Mobile money</option>
            <option value="CASH">Cash</option>
            <option value="OPENING">Already owed when the books opened</option>
          </select>
        </label>
      </div>
      <fieldset className="books-rates">
        <legend>Repayment schedule, as the agreement states it</legend>
        {schedule.map((s, n) => (
          <div key={n} className="expense-form-grid">
            <label className="tender-field">Due<input className="expense-input" aria-label={`Instalment ${n + 1} due`} type="date" value={s.dueOn} onChange={(e) => edit(n, { dueOn: e.target.value })} /></label>
            <MoneyField label={`Instalment ${n + 1} principal`} value={s.principal} onChange={(v) => edit(n, { principal: v })} />
            <MoneyField label={`Instalment ${n + 1} interest`} value={s.interest} onChange={(v) => edit(n, { interest: v })} />
          </div>
        ))}
        <button type="button" className="office-btn-soft pressable" onClick={() => setSchedule((rows) => [...rows, { dueOn: '', principal: '', interest: '' }])}>
          Add an instalment
        </button>
        {agrees ? null : (
          <p className="books-attn">The instalments repay {format(scheduled, money)} of principal; the loan is {principalMinor === null ? '—' : format(principalMinor, money)}.</p>
        )}
      </fieldset>
      <Refused text={write.failure} />
      <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
        {write.busy ? 'Recording…' : 'Record the loan'}
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Capital and dividends
// ---------------------------------------------------------------------------

const EQUITY_TEXT = {
  CAPITAL_INTRODUCED: 'Capital introduced',
  DIVIDEND_DECLARED: 'Dividend declared',
  DIVIDEND_PAID: 'Dividend paid',
} as const;
type EquityKind = keyof typeof EQUITY_TEXT;

export function EquityPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const view = useApiQuery(() => fetchEquityEvents(apiOptions), [apiOptions]);
  const money = useCurrencySpec();
  const [kind, setKind] = useState<EquityKind>('CAPITAL_INTRODUCED');
  const [occurredOn, setOccurredOn] = useState(localToday);
  const [amount, setAmount] = useState('');
  const [paidFrom, setPaidFrom] = useState<PaidFrom>('BANK');
  const [reference, setReference] = useState('');
  const write = useWrite(() => { setAmount(''); setReference(''); view.refresh(); });
  return (
    <Loading state={view.state} what="Capital and dividends" refresh={view.refresh}>
      {(v) => {
        const root = v.rootLocationId;
        const minorAmount = parseMoneyOrNull(amount, money);
        const ready = root !== null && minorAmount !== null && minorAmount > 0n && reference.trim() !== ''
          && (kind !== 'DIVIDEND_PAID' || minorAmount <= v.dividendsOwedMinor);
        return (
          <>
            {v.events.length === 0 ? null : (
              <ul className="books-list">
                {v.events.slice(0, 10).map((e) => (
                  <li key={e.id}>
                    {e.occurredOn} · {EQUITY_TEXT[e.kind as EquityKind] ?? e.kind} · <Money amount={e.amountMinor} /> · {e.reference} · {POSTING_TEXT[e.posting]}
                  </li>
                ))}
              </ul>
            )}
            <p className="books-note">Dividends declared and not yet paid: <Money amount={v.dividendsOwedMinor} />.</p>
            <form
              className="books-record-form"
              aria-label="Capital or dividend"
              onSubmit={(e) => {
                e.preventDefault();
                if (!ready || root === null || minorAmount === null) return;
                void write.run((key) =>
                  recordEquityEvent(
                    {
                      idempotencyKey: key, kind, occurredOn, amountMinor: minorAmount.toString(), reference: reference.trim(), locationId: root,
                      ...(kind === 'DIVIDEND_DECLARED' ? {} : { paidFrom }),
                    },
                    apiOptions,
                  ),
                );
              }}
            >
              {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
              <div className="expense-form-grid">
                <label className="tender-field">
                  What happened
                  <select className="expense-input" value={kind} onChange={(e) => setKind(e.target.value as EquityKind)}>
                    {(Object.keys(EQUITY_TEXT) as EquityKind[]).map((k) => (<option key={k} value={k}>{EQUITY_TEXT[k]}</option>))}
                  </select>
                </label>
                <label className="tender-field">Date<input className="expense-input" type="date" value={occurredOn} onChange={(e) => e.target.value !== '' && setOccurredOn(e.target.value)} /></label>
                <MoneyField label="Amount" value={amount} onChange={setAmount} />
              </div>
              <div className="expense-form-grid">
                {kind === 'DIVIDEND_DECLARED' ? (
                  <p className="books-note">A declaration moves no money: it is owed to shareholders until paid.</p>
                ) : (
                  <PaidFromSelect value={paidFrom} onChange={setPaidFrom} />
                )}
                <label className="tender-field">
                  Reference
                  <input className="expense-input" aria-label="Reference" value={reference} maxLength={80} placeholder={kind === 'DIVIDEND_DECLARED' ? 'Board resolution' : 'Bank reference'} onChange={(e) => setReference(e.target.value)} />
                </label>
              </div>
              <Refused text={write.failure} />
              <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
                {write.busy ? 'Recording…' : 'Record it'}
              </button>
            </form>
          </>
        );
      }}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Manual journals — the accountant's own entries
// ---------------------------------------------------------------------------

interface JournalRow { accountId: string; locationId: string; debit: string; credit: string; memo: string }

export function ManualJournalPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const view = useApiQuery(() => fetchManualJournals(apiOptions), [apiOptions]);
  return (
    <Loading state={view.state} what="Manual journals" refresh={view.refresh}>
      {(v) => (
        <>
          {v.journals.length === 0 ? null : (
            <ul className="books-list">
              {v.journals.slice(0, 10).map((j) => (
                <li key={j.id}>{j.journalDate} · {j.reference} · {j.reason} · {POSTING_TEXT[j.posting]}</li>
              ))}
            </ul>
          )}
          <ManualJournalForm
            key={v.journals.length}
            accounts={v.accounts.filter((a) => a.control === null)}
            locations={v.locations}
            defaultLocation={v.rootLocationId ?? v.locations[0]?.id ?? ''}
            apiOptions={apiOptions}
            onDone={view.refresh}
          />
        </>
      )}
    </Loading>
  );
}

function ManualJournalForm({
  accounts,
  locations,
  defaultLocation,
  apiOptions,
  onDone,
}: {
  readonly accounts: readonly JournalAccount[];
  readonly locations: readonly { readonly id: string; readonly name: string }[];
  readonly defaultLocation: string;
  readonly apiOptions: ApiCallOptions;
  readonly onDone: () => void;
}): ReactNode {
  const money = useCurrencySpec();
  const blank = (): JournalRow => ({ accountId: '', locationId: defaultLocation, debit: '', credit: '', memo: '' });
  const [journalDate, setJournalDate] = useState(localToday);
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState<readonly JournalRow[]>(() => [blank(), blank()]);
  const write = useWrite(onDone);
  const parsed = lines.map((l) => ({
    ...l,
    dr: l.debit.trim() === '' ? 0n : parseMoneyOrNull(l.debit, money),
    cr: l.credit.trim() === '' ? 0n : parseMoneyOrNull(l.credit, money),
  }));
  const linesOk = parsed.every((l) => l.accountId !== '' && l.locationId !== '' && l.dr !== null && l.cr !== null && (l.dr === 0n) !== (l.cr === 0n));
  const off = new Map<string, bigint>();
  for (const l of parsed) off.set(l.locationId, (off.get(l.locationId) ?? 0n) + (l.dr ?? 0n) - (l.cr ?? 0n));
  const unbalanced = [...off.values()].some((v) => v !== 0n);
  const ready = linesOk && !unbalanced && reference.trim() !== '' && reason.trim() !== '' && lines.length >= 2;
  const edit = (n: number, patch: Partial<JournalRow>): void => setLines((rows) => rows.map((r, i) => (i === n ? { ...r, ...patch } : r)));
  const totalDr = parsed.reduce((a, l) => a + (l.dr ?? 0n), 0n);
  const totalCr = parsed.reduce((a, l) => a + (l.cr ?? 0n), 0n);
  return (
    <form
      className="books-record-form"
      aria-label="Manual journal"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        void write.run((key) =>
          postManualJournal(
            {
              idempotencyKey: key, journalDate, reference: reference.trim(), reason: reason.trim(),
              lines: parsed.map((l) => ({
                accountId: l.accountId, locationId: l.locationId,
                debitMinor: (l.dr ?? 0n).toString(), creditMinor: (l.cr ?? 0n).toString(),
                ...(l.memo.trim() === '' ? {} : { memo: l.memo.trim() }),
              })),
            },
            apiOptions,
          ),
        );
      }}
    >
      <h4>New journal</h4>
      {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
      <div className="expense-form-grid">
        <label className="tender-field">Date<input className="expense-input" type="date" value={journalDate} onChange={(e) => e.target.value !== '' && setJournalDate(e.target.value)} /></label>
        <label className="tender-field">Reference<input className="expense-input" aria-label="Reference" value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} /></label>
      </div>
      <label className="tender-field">
        Why
        <input className="expense-input" aria-label="Why" value={reason} maxLength={500} placeholder="The reason an auditor will ask for" onChange={(e) => setReason(e.target.value)} />
      </label>
      {lines.map((l, n) => (
        <div key={n} className="expense-form-grid books-typed-line">
          <label className="tender-field">
            Account
            <select className="expense-input" aria-label={`Line ${n + 1} account`} value={l.accountId} onChange={(e) => edit(n, { accountId: e.target.value })}>
              <option value="">Choose…</option>
              {accounts.map((a) => (<option key={a.id} value={a.id}>{accountLabel(a)}</option>))}
            </select>
          </label>
          {locations.length > 1 ? (
            <label className="tender-field">
              Location
              <select className="expense-input" aria-label={`Line ${n + 1} location`} value={l.locationId} onChange={(e) => edit(n, { locationId: e.target.value })}>
                {locations.map((x) => (<option key={x.id} value={x.id}>{x.name}</option>))}
              </select>
            </label>
          ) : null}
          <MoneyField label={`Line ${n + 1} debit`} value={l.debit} onChange={(v) => edit(n, { debit: v })} />
          <MoneyField label={`Line ${n + 1} credit`} value={l.credit} onChange={(v) => edit(n, { credit: v })} />
        </div>
      ))}
      <button type="button" className="office-btn-soft pressable" onClick={() => setLines((rows) => [...rows, blank()])}>
        Add a line
      </button>
      <p className={unbalanced ? 'books-attn' : 'books-note'}>
        Debits <Money amount={totalDr} /> · credits <Money amount={totalCr} />
        {unbalanced ? ' — a journal balances at every location.' : ''}
      </p>
      <p className="books-note">Control accounts (cash, bank, receivables, payables, stock) are kept by their own records and are not offered.</p>
      <Refused text={write.failure} />
      <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
        {write.busy ? 'Posting…' : 'Post the journal'}
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// The accountant's figures
// ---------------------------------------------------------------------------

export function WriteDownPanel({ apiOptions }: { readonly apiOptions: ApiCallOptions }): ReactNode {
  const view = useApiQuery(() => fetchWriteDownState(apiOptions), [apiOptions]);
  const money = useCurrencySpec();
  const [locationId, setLocationId] = useState('');
  const [asAt, setAsAt] = useState(localToday);
  const [required, setRequired] = useState('');
  const [reason, setReason] = useState('');
  const write = useWrite(() => { setRequired(''); view.refresh(); });
  return (
    <Loading state={view.state} what="Stock and write-downs" refresh={view.refresh}>
      {(v) => {
        const here = v.locations.find((l) => l.locationId === locationId);
        const minorRequired = parseMoneyOrNull(required, money);
        const ready = here !== undefined && minorRequired !== null && minorRequired >= 0n && minorRequired <= here.stockMinor
          && minorRequired !== here.heldMinor && reason.trim() !== '';
        if (v.locations.length === 0) return <p className="books-note">No location holds stock in the books yet.</p>;
        return (
          <form
            className="books-record-form"
            aria-label="Stock write-down"
            onSubmit={(e) => {
              e.preventDefault();
              if (!ready || minorRequired === null) return;
              void write.run((key) =>
                recordInventoryWriteDown({ idempotencyKey: key, asAt, locationId, requiredMinor: minorRequired.toString(), reason: reason.trim() }, apiOptions),
              );
            }}
          >
            <p className="books-note">
              The write-down REQUIRED at a location, as the accountant states it. The ledger posts the change from what is
              held; stock at cost is untouched.
            </p>
            {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
            <label className="tender-field">
              Location
              <select className="expense-input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                <option value="">Choose a location…</option>
                {v.locations.map((l) => (
                  <option key={l.locationId} value={l.locationId}>
                    {l.name} · stock {format(l.stockMinor, money)} · written down {format(l.heldMinor, money)}
                  </option>
                ))}
              </select>
            </label>
            <div className="expense-form-grid">
              <label className="tender-field">As at<input className="expense-input" type="date" value={asAt} min={here?.asAt ?? undefined} onChange={(e) => e.target.value !== '' && setAsAt(e.target.value)} /></label>
              <MoneyField label="Write-down required" value={required} onChange={setRequired} />
            </div>
            <label className="tender-field">
              Basis
              <input className="expense-input" aria-label="Basis" value={reason} maxLength={500} placeholder="What makes this stock worth less than it cost" onChange={(e) => setReason(e.target.value)} />
            </label>
            <Refused text={write.failure} />
            <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
              {write.busy ? 'Recording…' : 'Record the write-down'}
            </button>
          </form>
        );
      }}
    </Loading>
  );
}

export function IncomeTaxPanel({ apiOptions, canProvide }: { readonly apiOptions: ApiCallOptions; readonly canProvide: boolean }): ReactNode {
  const [asAt, setAsAt] = useState(localToday);
  const view = useApiQuery(() => fetchIncomeTaxState(asAt, apiOptions), [apiOptions, asAt]);
  const money = useCurrencySpec();
  const [charge, setCharge] = useState('');
  const [basis, setBasis] = useState('');
  const [payment, setPayment] = useState('');
  const write = useWrite(() => { setCharge(''); view.refresh(); });
  return (
    <Loading state={view.state} what="Income tax" refresh={view.refresh}>
      {(v) => {
        if (v.fiscalYear === null) return <p className="books-attn">No fiscal year contains {asAt}.</p>;
        const fy = v.fiscalYear;
        const minorCharge = parseMoneyOrNull(charge, money);
        const ready = minorCharge !== null && minorCharge >= 0n && basis.trim() !== '' && (v.lastAsAt === null || asAt > v.lastAsAt);
        const paidMinor = parseMoneyOrNull(payment, money);
        const root = v.rootLocationId;
        return (
          <>
            <p className="books-note">
              {fy.code}: charge to date <Money amount={v.chargeToDateMinor ?? 0n} />
              {v.lastAsAt === null ? '' : ` (stated as at ${v.lastAsAt})`}; paid <Money amount={v.paidMinor ?? 0n} />. The charge is
              the accountant's one figure — this system holds no tax rate.
            </p>
            {canProvide ? (
              <form
                className="books-record-form"
                aria-label="Income-tax charge"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!ready || minorCharge === null) return;
                  void write.run((key) =>
                    recordIncomeTaxProvision({ idempotencyKey: key, asAt, chargeToDateMinor: minorCharge.toString(), basis: basis.trim() }, apiOptions),
                  );
                }}
              >
                {write.done !== null ? <PostingNote posting={write.done.posting} /> : null}
                <div className="expense-form-grid">
                  <label className="tender-field">As at<input className="expense-input" type="date" value={asAt} onChange={(e) => e.target.value !== '' && setAsAt(e.target.value)} /></label>
                  <MoneyField label="Charge for the year to date" value={charge} onChange={setCharge} />
                </div>
                <label className="tender-field">
                  Basis
                  <input className="expense-input" aria-label="Basis" value={basis} maxLength={500} placeholder="How the accountant arrived at it" onChange={(e) => setBasis(e.target.value)} />
                </label>
                <Refused text={write.failure} />
                <button type="submit" className="office-btn pressable" disabled={write.busy || !ready}>
                  {write.busy ? 'Recording…' : 'Record the charge'}
                </button>
              </form>
            ) : null}
            {root === null ? null : (
              <PaymentForm
                title={`Pay income tax for ${fy.code}`}
                extraReady={paidMinor !== null && paidMinor > 0n}
                onDone={() => { setPayment(''); view.refresh(); }}
                onSubmit={(f, key) =>
                  recordIncomeTaxPayment(
                    { idempotencyKey: key, fyCode: fy.code, paidOn: f.paidOn, paidFrom: f.paidFrom, reference: f.reference, amountMinor: (paidMinor ?? 0n).toString(), locationId: root },
                    apiOptions,
                  )
                }
              >
                <MoneyField label="Amount paid" value={payment} onChange={setPayment} />
              </PaymentForm>
            )}
          </>
        );
      }}
    </Loading>
  );
}
