/**
 * THE BOOKS SWITCHES — today one: whether the receiving form asks for the tax
 * printed on a supplier's invoice.
 *
 * What the switch does and does not do, because it is easy to over-read:
 *  - ON: the receiving form shows the invoice number and one amount per tax
 *    code. Recoverable tax posts to input tax; the rest goes into the cost of
 *    the goods.
 *  - OFF: the form asks for none of it, and receipts post at their net cost.
 *  - EITHER WAY the server accepts the tax lines a receipt carries, so a
 *    receipt queued offline before somebody flipped the switch still lands.
 *    Turning it off never rewrites a receipt already recorded.
 *
 * Changing it is configuration, online only, and the server re-checks
 * `books.settings.manage` (Accounts in the template). Every change is a new
 * row; the history is kept.
 */
import { useState, type ReactNode } from 'react';
import { fetchBooksSettings, setPurchaseTaxCapture } from '../../data/api/books';
import type { ApiCallOptions } from '../../data/api/client';
import { CAPABILITY, holdsCapability, type PermissionsState } from '../../data/api/session';
import { useApiQuery } from '../../data/api/use-api-query';
import { uuidv7 } from '../../lib/uuidv7';

export function PurchaseTaxSwitch({
  apiOptions,
  permissions,
}: {
  readonly apiOptions: ApiCallOptions;
  readonly permissions?: PermissionsState | undefined;
}): ReactNode {
  const settings = useApiQuery(() => fetchBooksSettings(apiOptions), [apiOptions]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const canChange = permissions !== undefined && holdsCapability(permissions, CAPABILITY.booksSettingsManage);

  if (settings.state.status !== 'ready') return null;
  const on = settings.state.data.capturePurchaseTax;

  const flip = async (): Promise<void> => {
    setBusy(true);
    setFailure(null);
    const r = await setPurchaseTaxCapture({ idempotencyKey: uuidv7(), enabled: !on }, apiOptions);
    setBusy(false);
    if (!r.ok) {
      setFailure(r.failure.detail === null ? r.failure.message : `${r.failure.message} ${r.failure.detail}`);
      return;
    }
    settings.refresh();
  };

  return (
    <section className="books-setting" aria-label="Purchase tax on goods receipts">
      <div>
        <strong>Tax on supplier invoices</strong>{' '}
        <span className={on ? 'books-ok' : 'books-note'} role="status">
          {on ? 'Asked for when goods are received' : 'Not asked for'}
        </span>
        <p className="books-note">
          {on
            ? 'The receiving form asks for the supplier’s invoice number and the tax printed on it. Recoverable tax is held as input tax; the rest is added to the cost of the goods.'
            : 'Goods receipts are booked at their cost before tax. Turn this on if your suppliers charge you tax you can recover.'}
        </p>
        {failure === null ? null : (
          <p className="books-attn" role="alert">
            {failure}
          </p>
        )}
      </div>
      {canChange ? (
        <button
          type="button"
          className="secondary-action pressable"
          disabled={busy}
          aria-pressed={on}
          onClick={() => void flip()}
        >
          {busy ? 'Saving…' : on ? 'Stop asking' : 'Start asking'}
        </button>
      ) : null}
    </section>
  );
}
