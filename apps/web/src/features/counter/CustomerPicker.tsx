/**
 * Choosing the customer for a credit sale: type to narrow the list, tap to
 * choose — and, for a session that may open credit accounts, "Add new
 * customer" as the last option.
 *
 * The WAI-ARIA combobox pattern: a text input that owns a listbox. Arrow keys
 * move through the options, Enter chooses, Escape closes. The list opens on a
 * tap or on typing, not on focus — focus coming back from the add-customer
 * sheet must not throw the list open again.
 *
 * Matching is the catalogue's own normalisation (`lib/search`): case, spaces
 * and separators are ignored, so "024 412" finds "0244-12…" and "kofi a"
 * finds "Kofi Asante". Name, code and phone are all searched; the list is
 * rendered in the flow, not floated, so it is never clipped by the payment
 * column on a small tablet.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import type { CreditCustomer } from '../../data/queries/customers';
import { normalizeForSearch } from '../../lib/search';
import { Icon } from '../../ui/Icon';

/** Long lists stay quick on a low-end tablet; the rest is one more letter away. */
export const MAX_SHOWN = 50;

export function matchesCustomer(query: string, c: CreditCustomer): boolean {
  const q = normalizeForSearch(query);
  if (q.length === 0) return true;
  return (
    normalizeForSearch(c.name).includes(q) ||
    normalizeForSearch(c.code).includes(q) ||
    (c.phone !== null && normalizeForSearch(c.phone).includes(q))
  );
}

export function CustomerPicker({
  label,
  customers,
  value,
  onChange,
  onAddNew,
}: {
  readonly label: string;
  readonly customers: readonly CreditCustomer[];
  /** The chosen customer's id, or '' for none. */
  readonly value: string;
  readonly onChange: (customerId: string) => void;
  /**
   * Offer "Add new customer" as the last option. Called with whatever was
   * typed, so the new customer's name can start from it. Absent: no option.
   */
  readonly onAddNew?: (typed: string) => void;
}): ReactNode {
  const id = useId();
  const labelId = `${id}-label`;
  const listId = `${id}-list`;
  const optionId = (i: number): string => `${id}-opt-${String(i)}`;

  const [query, setQuery] = useState('');
  /** True while the text is a search, false while it shows the chosen customer. */
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  const selected = customers.find((c) => c.id === value) ?? null;
  const search = editing ? query : '';
  const matches = useMemo(() => customers.filter((c) => matchesCustomer(search, c)), [customers, search]);
  const shown = matches.slice(0, MAX_SHOWN);
  const addIndex = onAddNew === undefined ? -1 : shown.length;
  const optionCount = shown.length + (onAddNew === undefined ? 0 : 1);

  // Keep the highlighted option in view as the arrow keys move it.
  useEffect(() => {
    if (!open) return;
    document.getElementById(`${id}-opt-${String(active)}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, open, id]);

  const openList = (): void => {
    if (open) return;
    const at = selected === null ? -1 : shown.findIndex((c) => c.id === selected.id);
    setActive(at >= 0 ? at : 0);
    setOpen(true);
  };

  const choose = (c: CreditCustomer): void => {
    onChange(c.id);
    setQuery('');
    setEditing(false);
    setOpen(false);
  };

  const addNew = (): void => {
    setOpen(false);
    onAddNew?.(editing ? query.trim() : '');
  };

  const activate = (i: number): void => {
    if (i === addIndex) addNew();
    else {
      const c = shown[i];
      if (c !== undefined) choose(c);
    }
  };

  const typed = search.trim();
  return (
    <div className="combo">
      <span id={labelId} className="combo-label">
        {label}
      </span>
      <div className="combo-field">
        <Icon name="search" size={20} />
        <input
          className="tender-customer combo-input"
          type="text"
          role="combobox"
          aria-labelledby={labelId}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          {...(open && optionCount > 0 ? { 'aria-activedescendant': optionId(active) } : {})}
          autoComplete="off"
          autoCapitalize="words"
          placeholder="Search by name, code or phone"
          value={editing ? query : (selected?.name ?? '')}
          onClick={openList}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => setOpen(false)}
          onChange={(e) => {
            setQuery(e.currentTarget.value);
            setEditing(true);
            setActive(0);
            setOpen(true);
            // The text no longer names the chosen customer: nobody is chosen.
            if (value !== '') onChange('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (!open) {
                openList();
                return;
              }
              if (optionCount === 0) return;
              const step = e.key === 'ArrowDown' ? 1 : -1;
              setActive((a) => (a + step + optionCount) % optionCount);
            } else if (e.key === 'Enter') {
              if (open && optionCount > 0) {
                e.preventDefault();
                activate(active);
              }
            } else if (e.key === 'Escape' && open) {
              e.preventDefault();
              setOpen(false);
            }
          }}
        />
      </div>
      {open ? (
        <div className="combo-pop">
          {customers.length === 0 ? (
            <p className="combo-note">No credit customers on this device yet.</p>
          ) : matches.length === 0 ? (
            <p className="combo-note" role="status">
              No customer matches “{typed}”.
            </p>
          ) : null}
          <ul id={listId} role="listbox" aria-labelledby={labelId} className="combo-list">
            {shown.map((c, i) => (
              <li
                key={c.id}
                id={optionId(i)}
                role="option"
                aria-selected={c.id === value}
                className={`combo-option${i === active ? ' active' : ''}`}
                // Keep focus in the input, so the blur does not close the list
                // before the tap lands.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(c)}
              >
                <span className="combo-option-name">{c.name}</span>
                <span className="combo-option-meta">
                  {[c.code, c.phone].filter((x): x is string => x !== null && x.length > 0).join(' · ')}
                </span>
              </li>
            ))}
            {onAddNew === undefined ? null : (
              <li
                id={optionId(addIndex)}
                role="option"
                aria-selected={false}
                className={`combo-option combo-add${addIndex === active ? ' active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={addNew}
              >
                <Icon name="plus" size={20} />
                <span className="combo-option-name">
                  {typed.length > 0 ? `Add “${typed}” as a new customer` : 'Add new customer'}
                </span>
              </li>
            )}
          </ul>
          {matches.length > MAX_SHOWN ? (
            <p className="combo-note">
              Showing {String(MAX_SHOWN)} of {String(matches.length)} — type more to narrow it down.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
