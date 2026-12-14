/**
 * The pieces every accounting-record panel is built from (Group B and C):
 * a lazily mounted panel, a loading frame, a write that keeps its
 * idempotency key across retries, and the note that says what the ledger did
 * with the document.
 */
import { useState, type ReactNode } from 'react';
import type { PostingOutcome, Recorded } from '../../data/api/books';
import type { ApiFailure, ApiResult } from '../../data/api/client';
import type { useApiQuery } from '../../data/api/use-api-query';
import { uuidv7 } from '../../lib/uuidv7';
import { Icon } from '../../ui/Icon';
import { ServerPending, ServerUnavailable } from '../shell/ServerAnswer';

export function localToday(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function said(failure: ApiFailure): string {
  return failure.detail === null ? failure.message : `${failure.message} ${failure.detail}`;
}

export const PAID_FROM_CHOICES = [
  ['BANK', 'Bank'],
  ['MOBILE_MONEY', 'Mobile money'],
  ['CASH', 'Cash'],
] as const;
export type PaidFrom = (typeof PAID_FROM_CHOICES)[number][0];

export function PaidFromSelect({ value, onChange }: { readonly value: PaidFrom; readonly onChange: (v: PaidFrom) => void }): ReactNode {
  return (
    <label className="tender-field">
      Paid from
      <select className="expense-input" value={value} onChange={(e) => onChange(e.target.value as PaidFrom)}>
        {PAID_FROM_CHOICES.map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** What the ledger did with the document, straight after it was recorded. */
export function PostingNote({ posting }: { readonly posting: PostingOutcome | null }): ReactNode {
  if (posting === null) return <p className="books-ok" role="status">Recorded.</p>;
  if (posting.status === 'posted' || posting.status === 'duplicate') {
    return <p className="books-ok" role="status">Recorded and posted to the ledger.</p>;
  }
  if (posting.status === 'exception') {
    return (
      <p className="books-attn" role="status">
        Recorded, but it could not post yet: {posting.errorCode}
        {posting.detail === null ? '' : ` — ${posting.detail}`}. It is listed with the other documents
        waiting to post, and posts when that is put right.
      </p>
    );
  }
  return <p className="books-note" role="status">Recorded. The ledger will post it on its next run.</p>;
}

export function Refused({ text }: { readonly text: string | null }): ReactNode {
  if (text === null) return null;
  return (
    <p className="sale-refused" role="alert">
      <Icon name="alert" size={22} />
      <span>{text}</span>
    </p>
  );
}

/**
 * One write, held across retries: the key is minted when the form is first
 * used and kept until a write succeeds, so a retry after a timeout is the
 * same document, never a second one.
 */
export function useWrite(onDone: () => void): {
  readonly busy: boolean;
  readonly failure: string | null;
  readonly done: Recorded | null;
  readonly run: (call: (key: string) => Promise<ApiResult<Recorded>>) => Promise<void>;
  readonly reset: () => void;
} {
  const [key, setKey] = useState(() => uuidv7());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [done, setDone] = useState<Recorded | null>(null);
  return {
    busy,
    failure,
    done,
    run: async (call) => {
      setBusy(true);
      setFailure(null);
      const r = await call(key);
      setBusy(false);
      if (!r.ok) {
        const text = said(r.failure);
        setFailure(text);
        // The ledger moved, or the chart changed: show the current figures.
        if (/LEDGER_MOVED|CHART_CHANGED|POLICY_CHANGED/.test(text)) onDone();
        return;
      }
      setDone(r.data);
      setKey(uuidv7());
      onDone();
    },
    reset: () => {
      setDone(null);
      setFailure(null);
    },
  };
}

export function Loading<T>({
  state,
  what,
  refresh,
  children,
}: {
  readonly state: ReturnType<typeof useApiQuery<T>>['state'];
  readonly what: string;
  readonly refresh: () => void;
  readonly children: (data: T) => ReactNode;
}): ReactNode {
  if (state.status === 'loading') return <ServerPending what={what} rows={2} slow={state.slow} />;
  if (state.status === 'failed') return <ServerUnavailable what={what} failure={state.failure} onRetry={refresh} />;
  return children(state.data);
}

export function Panel({
  title,
  summary,
  children,
}: {
  readonly title: string;
  readonly summary: string;
  readonly children: () => ReactNode;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = `books-record-${title.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <section className="tile books-record" aria-labelledby={`${id}-h`}>
      <button
        type="button"
        className="books-record-head pressable"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        <span>
          <strong id={`${id}-h`}>{title}</strong>
          <span className="books-note">{summary}</span>
        </span>
        <Icon name={open ? 'minus' : 'plus'} size={20} />
      </button>
      {open ? (
        <div id={id} className="books-record-body">
          {children()}
        </div>
      ) : null}
    </section>
  );
}

export function PaymentForm({
  title,
  onSubmit,
  onDone,
  children,
  extraReady = true,
}: {
  readonly title: string;
  readonly onSubmit: (fields: { paidOn: string; paidFrom: PaidFrom; reference: string }, key: string) => Promise<ApiResult<Recorded>>;
  readonly onDone: () => void;
  readonly children?: ReactNode;
  readonly extraReady?: boolean;
}): ReactNode {
  const [paidOn, setPaidOn] = useState(localToday);
  const [paidFrom, setPaidFrom] = useState<PaidFrom>('BANK');
  const [reference, setReference] = useState('');
  const write = useWrite(onDone);
  if (write.done !== null) return <PostingNote posting={write.done.posting} />;
  return (
    <form
      className="books-record-form"
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        void write.run((key) => onSubmit({ paidOn, paidFrom, reference: reference.trim() }, key));
      }}
    >
      <h4>{title}</h4>
      {children}
      <div className="expense-form-grid">
        <label className="tender-field">
          Date paid
          <input className="expense-input" type="date" value={paidOn} onChange={(e) => e.target.value !== '' && setPaidOn(e.target.value)} />
        </label>
        <PaidFromSelect value={paidFrom} onChange={setPaidFrom} />
      </div>
      <label className="tender-field">
        Reference
        <input className="expense-input" value={reference} maxLength={80} placeholder="Bank or payment reference" onChange={(e) => setReference(e.target.value)} />
      </label>
      <Refused text={write.failure} />
      <button type="submit" className="office-btn pressable" disabled={write.busy || reference.trim() === '' || !extraReady}>
        {write.busy ? 'Recording…' : 'Record the payment'}
      </button>
    </form>
  );
}
