import { Check, Minus } from 'lucide-react';
import type { CSSProperties } from 'react';
import { PRODUCT_NAME } from '@/lib/site';

/**
 * An honest comparison. The notebook wins on working offline; a cloud till's
 * column says "varies" wherever products differ, rather than claiming the worst.
 */
type Cell = { ok: boolean | null; text: string };
const yes = (text: string): Cell => ({ ok: true, text });
const no = (text: string): Cell => ({ ok: false, text });
const some = (text: string): Cell => ({ ok: null, text });

const ROWS: readonly { need: string; book: Cell; cloud: Cell; us: Cell }[] = [
  { need: 'Keeps selling with no network', book: yes('Always'), cloud: some('Often limited or stops'), us: yes('For hours or days') },
  { need: 'Every outlet’s sales in one view', book: no('When someone phones in'), cloud: yes('While connected'), us: yes('As each outlet syncs') },
  { need: 'One credit limit across outlets', book: no('Kept in heads'), cloud: some('Varies'), us: yes('Held, and conflicts go to a person') },
  { need: 'Stock by outlet, with transfers', book: no('Counted by hand'), cloud: some('Varies'), us: yes('Recorded at both ends') },
  { need: 'Goods sold by weight or length', book: yes('Written by hand'), cloud: some('Varies'), us: yes('Counted exactly') },
  { need: 'Books kept as you trade', book: no('Typed up later'), cloud: some('Often a separate package'), us: yes('Double-entry, by outlet') },
  { need: 'Runs on a low-cost Android tablet', book: yes('No device at all'), cloud: some('Varies'), us: yes('Also phones and laptops') },
];

function Mark({ cell, strong }: { cell: Cell; strong?: boolean }) {
  return (
    <span className="flex items-start gap-2">
      {cell.ok === true ? (
        <Check className={`mt-0.5 size-4 shrink-0 ${strong ? 'text-violet-ink' : 'text-foreground'}`} strokeWidth={2} aria-label="Yes" />
      ) : cell.ok === false ? (
        <Minus className="mt-0.5 size-4 shrink-0 text-muted-foreground" strokeWidth={2} aria-label="No" />
      ) : (
        <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-muted-foreground/60" aria-label="Partly" role="img" />
      )}
      <span className={strong ? 'text-foreground' : 'text-muted-foreground'}>{cell.text}</span>
    </span>
  );
}

export function CompareSection() {
  return (
    <section aria-labelledby="compare-title" className="py-24 sm:py-32">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div data-reveal className="max-w-2xl">
          <p className="text-sm font-medium text-violet-ink">Compared</p>
          <h2 id="compare-title" className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
            Why not a notebook, a spreadsheet or a cloud till?
          </h2>
          <p className="mt-4 text-lg text-muted-foreground text-pretty">The notebook never needs a network. It just never adds up across outlets.</p>
        </div>

        {/* Phones: one block per need, this product's answer first. */}
        <ul data-reveal className="mt-10 border-b md:hidden">
          {ROWS.map((r) => (
            <li key={r.need} className="grid gap-2 border-t py-5 text-[15px]">
              <p className="font-medium">{r.need}</p>
              <span className="then-in block">
                <Mark cell={r.us} strong />
              </span>
              <p className="grid grid-cols-2 gap-3 text-sm">
                <span>
                  <span className="mb-1 block text-xs text-muted-foreground">Notebook</span>
                  <Mark cell={r.book} />
                </span>
                <span>
                  <span className="mb-1 block text-xs text-muted-foreground">Cloud till</span>
                  <Mark cell={r.cloud} />
                </span>
              </p>
            </li>
          ))}
        </ul>

        <div data-reveal className="mt-12 hidden md:block">
          <table className="w-full border-separate border-spacing-0 text-left text-[15px]">
            <caption className="sr-only">How {PRODUCT_NAME} compares with a notebook or spreadsheet and a cloud till</caption>
            <thead>
              <tr>
                <th scope="col" className="w-[28%] pb-4 font-medium text-muted-foreground">
                  What you need
                </th>
                <th scope="col" className="w-[24%] pb-4 font-medium text-muted-foreground">
                  Notebook or spreadsheet
                </th>
                <th scope="col" className="w-[24%] pb-4 font-medium text-muted-foreground">
                  A typical cloud till
                </th>
                <th scope="col" className="w-[24%] rounded-t-xl border-x border-t border-violet/25 bg-secondary px-4 pb-4 pt-4 font-medium text-foreground">
                  {PRODUCT_NAME}
                </th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map((r, i) => {
                const last = i === ROWS.length - 1;
                return (
                  <tr key={r.need}>
                    <th scope="row" className="border-t py-4 pr-6 font-medium">
                      {r.need}
                    </th>
                    <td className="border-t py-4 pr-6">
                      <Mark cell={r.book} />
                    </td>
                    <td className="border-t py-4 pr-6">
                      <Mark cell={r.cloud} />
                    </td>
                    <td className={`border-x border-t border-x-violet/25 bg-secondary px-4 py-4 ${last ? 'rounded-b-xl border-b border-b-violet/25' : ''}`}>
                      <span className="pop-in block" style={{ '--d': i } as CSSProperties}>
                        <Mark cell={r.us} strong />
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
