/**
 * "Getting set up" — the first thing a new business's owner sees on the
 * office home page (onboarding proposal §3.6).
 *
 * The server decides every step (`setup.checklist`); this card only words
 * them and links each one to the page where it is done. Nothing is
 * remembered on this device: a step is done when the server says so.
 *
 * Shown to a session holding an administration capability, and only while a
 * step is still open. Gated by CAPABILITY, never by role name (CLAUDE.md §2.9).
 * Counts only — no money is shown here.
 */
import type { ReactNode } from 'react';
import type { ApiCallOptions } from '../../data/api/client';
import { CAPABILITY, holdsCapability, type PermissionsState } from '../../data/api/session';
import { fetchSetupChecklist, type SetupChecklist as Checklist } from '../../data/api/setup';
import { useApiQuery } from '../../data/api/use-api-query';
import { Icon } from '../../ui/Icon';
import type { DestinationId } from '../shell/destinations';

export interface SetupStep {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly done: boolean;
  /** Where the step is done, when it is done in this app. */
  readonly open: DestinationId | null;
}

const plural = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`;

/** The checklist in the order a new business works through it. Pure; tested. */
export function setupSteps(c: Checklist): SetupStep[] {
  const missing = c.receiptNumbering.missing;
  return [
    {
      id: 'locations',
      title: 'Add your selling locations',
      detail: c.locations.done ? plural(c.locations.outlets, 'selling location', 'selling locations') : 'No selling location yet.',
      done: c.locations.done,
      open: 'locations',
    },
    {
      id: 'catalogue',
      title: 'Load your products and prices',
      detail:
        c.catalogue.products === 0
          ? 'No products yet — import them from a spreadsheet.'
          : `${plural(c.catalogue.products, 'product', 'products')}, ${String(c.catalogue.priced)} priced.`,
      done: c.catalogue.done,
      open: 'products',
    },
    {
      id: 'openingStock',
      title: 'Count your opening stock',
      detail: c.openingStock.done
        ? `Stock recorded at ${plural(c.openingStock.locationsWithStock, 'location', 'locations')}.`
        : 'No stock recorded anywhere yet.',
      done: c.openingStock.done,
      open: 'opening',
    },
    {
      id: 'staffAndDevices',
      title: 'Add your staff and set up a till',
      detail: `${plural(c.staffAndDevices.people, 'person', 'people')} · ${plural(
        c.staffAndDevices.devices,
        'device',
        'devices',
      )}, ${String(c.staffAndDevices.sellingDevices)} at a selling location.`,
      done: c.staffAndDevices.done,
      open: 'devices',
    },
    {
      id: 'receiptNumbering',
      title: 'Receipt numbering',
      detail:
        missing.length === 0
          ? 'Every selling location numbers its own receipts.'
          : `Not set up for ${missing.map((m) => `${m.name} (${m.code})`).join(', ')}. Ask your provider to set a receipt format.`,
      done: c.receiptNumbering.done,
      open: null,
    },
    ...(c.books === null
      ? []
      : [
          {
            id: 'books',
            title: 'Set up your books',
            detail: c.books.done
              ? `${plural(c.books.postableAccounts, 'account', 'accounts')} to post to.`
              : 'No chart of accounts yet. Sales are still recorded, and each waits in Books as unposted until a chart reviewed by a qualified accountant is installed. Ask your provider.',
            done: c.books.done,
            open: null,
          } satisfies SetupStep,
        ]),
    {
      id: 'goLive',
      title: 'Go live',
      detail: c.goLive.done
        ? 'This business is trading.'
        : c.goLive.unconfirmedTaxCodes.length > 0
          ? `Tax rates waiting to be confirmed: ${c.goLive.unconfirmedTaxCodes.join(', ')}. Your provider switches the business on once they are.`
          : 'Your provider switches the business on when the steps above are done.',
      done: c.goLive.done,
      open: null,
    },
  ];
}

const ADMIN = [CAPABILITY.adminUser, CAPABILITY.adminDeviceEnrol, CAPABILITY.adminRole, CAPABILITY.adminLocation];

export function SetupChecklist({
  permissions,
  apiOptions,
  onOpen,
}: {
  readonly permissions: PermissionsState;
  readonly apiOptions: ApiCallOptions;
  readonly onOpen?: ((id: DestinationId) => void) | undefined;
}): ReactNode {
  const isAdmin = ADMIN.some((c) => holdsCapability(permissions, c));
  // Never requested by a session that could not see it.
  const q = useApiQuery<Checklist>(
    () =>
      isAdmin
        ? fetchSetupChecklist(apiOptions)
        : Promise.resolve({
            ok: false,
            failure: { kind: 'forbidden', message: 'Not part of what you can see.', detail: null, status: null },
          }),
    [isAdmin, apiOptions],
  );
  // Quiet on failure: the dashboard below still works, and the checklist is
  // an aid, not a gate. It reappears on the next visit.
  if (!isAdmin || q.state.status !== 'ready') return null;
  const steps = setupSteps(q.state.data);
  const done = steps.filter((s) => s.done).length;
  if (done === steps.length) return null;
  const pct = Math.round((done * 100) / steps.length);

  return (
    <section className="setup-card" aria-labelledby="setup-title">
      <header className="setup-head">
        <div>
          <h2 id="setup-title">Getting set up</h2>
          <p>
            {String(done)} of {String(steps.length)} done
          </p>
        </div>
        <div
          className="setup-progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={steps.length}
          aria-valuenow={done}
          aria-label="Setup progress"
        >
          <span style={{ width: `${String(pct)}%` }} />
        </div>
      </header>
      <ol className="setup-steps">
        {steps.map((s) => (
          <li key={s.id} className={s.done ? 'setup-step done' : 'setup-step'}>
            <span className="setup-mark" aria-hidden="true">
              {s.done ? <Icon name="check" size={16} /> : null}
            </span>
            <span className="setup-text">
              <b>{s.title}</b>
              <small>{s.detail}</small>
            </span>
            {!s.done && s.open !== null && onOpen !== undefined ? (
              <button type="button" className="secondary-action pressable" onClick={() => onOpen(s.open!)}>
                Open
              </button>
            ) : null}
            <span className="visually-hidden">{s.done ? 'Done' : 'Not done'}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
