/**
 * GROUP A LEFTOVER RULES (0043) — one half of a transfer, posted alone
 * through the head office's in-transit account, and the opening position's
 * receivables and payables per customer and per supplier.
 *
 * Money-touching code, CLAUDE.md §2.7 category 1: exact figures by example,
 * balance per location and clearing netting to zero by property — and, for
 * transfers, that a despatch and its receipt at the same value leave nothing
 * in transit and nothing in income.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertBalances,
  clearingNets,
  directReceiptEntry,
  lateOpeningCountEntry,
  openingBalanceEntry,
  openingPosition,
  stockAdjustmentEntry,
  transferHalfEntry,
  UnbalancedRuleError,
  type OpeningBalanceDocument,
  type PostingRole,
  type ProposedLine,
} from '../src/posting/rules.js';

const ROOT = '018f0000-0000-8000-8000-00000000a000';
const TECHIMAN = '018f0000-0000-8000-8000-00000000a001';
const SUNYANI = '018f0000-0000-8000-8000-00000000a002';
const CEMENT = '018f0000-0000-8000-8000-00000000c001';
const CUST1 = '018f0000-0000-8000-8000-00000000d001';
const CUST2 = '018f0000-0000-8000-8000-00000000d002';
const SUPP1 = '018f0000-0000-8000-8000-00000000b001';

const locArb = fc.constantFrom(ROOT, TECHIMAN, SUNYANI);

function net(lines: readonly ProposedLine[], role: PostingRole, loc?: string): bigint {
  return lines
    .filter((l) => l.role === role && (loc === undefined || l.locationId === loc))
    .reduce((a, l) => a + l.debitMinor - l.creditMinor, 0n);
}

describe('one half of a transfer, through head office in transit', () => {
  it('despatch from an outlet: in transit at HQ, stock out at the outlet, clearing between them', () => {
    const e = transferHalfEntry({
      movementId: 'm1', businessDate: '2027-01-05', direction: 'OUT', locationId: TECHIMAN,
      rootLocationId: ROOT, costMinor: 120_000n, productCategoryId: CEMENT,
    });
    expect(e.sourceKind).toBe('stock_transfer');
    expect(e.sourceId).toBe('m1');
    expect(net(e.lines, 'INVENTORY_IN_TRANSIT', ROOT)).toBe(120_000n);
    expect(net(e.lines, 'INVENTORY', TECHIMAN)).toBe(-120_000n);
    expect(net(e.lines, 'INTERLOC_CLEARING', TECHIMAN)).toBe(120_000n);
    expect(net(e.lines, 'INTERLOC_CLEARING', ROOT)).toBe(-120_000n);
    assertBalances('t', e.lines);
    expect(e.lines.find((l) => l.role === 'INVENTORY')?.productCategoryId).toBe(CEMENT);
  });

  it('receipt at an outlet mirrors it', () => {
    const e = transferHalfEntry({
      movementId: 'm2', businessDate: '2027-01-07', direction: 'IN', locationId: SUNYANI,
      rootLocationId: ROOT, costMinor: 120_000n,
    });
    expect(net(e.lines, 'INVENTORY', SUNYANI)).toBe(120_000n);
    expect(net(e.lines, 'INVENTORY_IN_TRANSIT', ROOT)).toBe(-120_000n);
    expect(net(e.lines, 'INTERLOC_CLEARING', SUNYANI)).toBe(-120_000n);
    assertBalances('t', e.lines);
  });

  it('at head office itself there is nothing to clear', () => {
    const e = transferHalfEntry({
      movementId: 'm3', businessDate: '2027-01-05', direction: 'OUT', locationId: ROOT, rootLocationId: ROOT, costMinor: 5n,
    });
    expect(e.lines.map((l) => l.role).sort()).toEqual(['INVENTORY', 'INVENTORY_IN_TRANSIT']);
  });

  it('refuses a half with no value', () => {
    for (const costMinor of [0n, -1n]) {
      expect(() => transferHalfEntry({
        movementId: 'm', businessDate: '2027-01-05', direction: 'IN', locationId: TECHIMAN, rootLocationId: ROOT, costMinor,
      })).toThrow(UnbalancedRuleError);
    }
  });

  it('property: a despatch and its receipt at one value leave nothing in transit, nothing in clearing, nothing in income', () => {
    fc.assert(fc.property(locArb, locArb, fc.bigInt({ min: 1n, max: 10n ** 15n }), (from, to, v) => {
      const out = transferHalfEntry({ movementId: 'a', businessDate: 'd', direction: 'OUT', locationId: from, rootLocationId: ROOT, costMinor: v });
      const inn = transferHalfEntry({ movementId: 'b', businessDate: 'd', direction: 'IN', locationId: to, rootLocationId: ROOT, costMinor: v });
      for (const e of [out, inn]) {
        assertBalances('t', e.lines);
        expect(clearingNets(e.lines)).toBe(true);
      }
      const all = [...out.lines, ...inn.lines];
      expect(net(all, 'INVENTORY_IN_TRANSIT')).toBe(0n);
      expect(net(all, 'INVENTORY')).toBe(0n);
      if (from !== to) {
        expect(net(all, 'INVENTORY', from)).toBe(-v);
        expect(net(all, 'INVENTORY', to)).toBe(v);
      }
      // Stock, transit and clearing — and nothing else: no income, no cost of sales.
      expect([...new Set(all.map((l) => l.role))].sort()).toEqual(
        from === ROOT && to === ROOT
          ? ['INVENTORY', 'INVENTORY_IN_TRANSIT']
          : ['INTERLOC_CLEARING', 'INVENTORY', 'INVENTORY_IN_TRANSIT'],
      );
    }));
  });

  it('property: halves valued differently leave exactly the difference in transit', () => {
    fc.assert(fc.property(
      fc.bigInt({ min: 1n, max: 10n ** 12n }), fc.bigInt({ min: 1n, max: 10n ** 12n }),
      (left, came) => {
        const out = transferHalfEntry({ movementId: 'a', businessDate: 'd', direction: 'OUT', locationId: TECHIMAN, rootLocationId: ROOT, costMinor: left });
        const inn = transferHalfEntry({ movementId: 'b', businessDate: 'd', direction: 'IN', locationId: SUNYANI, rootLocationId: ROOT, costMinor: came });
        expect(net([...out.lines, ...inn.lines], 'INVENTORY_IN_TRANSIT')).toBe(left - came);
      },
    ));
  });
});

describe('a stock adjustment, as the sweep feeds it', () => {
  it('a shortage carries the tenant\'s reason as the memo, never as a branch', () => {
    const e = stockAdjustmentEntry({ movementId: 'm', businessDate: 'd', locationId: TECHIMAN, reasonCode: 'BREAKAGE', valueMinor: -4_000n });
    expect(net(e.lines, 'STOCK_ADJ', TECHIMAN)).toBe(4_000n);
    expect(net(e.lines, 'INVENTORY', TECHIMAN)).toBe(-4_000n);
    expect(e.lines.find((l) => l.role === 'STOCK_ADJ')?.memo).toBe('BREAKAGE');
  });

  it('property: any non-zero value balances, in the direction of its sign', () => {
    fc.assert(fc.property(fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }), fc.string({ minLength: 1, maxLength: 12 }), (v, reason) => {
      fc.pre(v !== 0n);
      const e = stockAdjustmentEntry({ movementId: 'm', businessDate: 'd', locationId: SUNYANI, reasonCode: reason, valueMinor: v });
      assertBalances('a', e.lines);
      expect(net(e.lines, 'INVENTORY', SUNYANI)).toBe(v);
    }));
  });
});

describe('opening position — receivables and payables per customer and per supplier', () => {
  const doc: Omit<OpeningBalanceDocument, 'retainedEarningsMinor'> = {
    openingId: 'o1', asAt: '2026-12-31', rootLocationId: ROOT,
    stock: [], cash: [], typed: [],
    receivables: [
      { locationId: TECHIMAN, customerId: CUST1, amountMinor: 300_000n },
      { locationId: SUNYANI, customerId: CUST2, amountMinor: 50_000n },
    ],
    payables: [{ locationId: TECHIMAN, supplierId: SUPP1, amountMinor: 120_000n }],
    statedCapitalMinor: 200_000n,
  };

  it('counts what customers owe and what suppliers are owed in the net assets', () => {
    expect(openingPosition(doc)).toEqual({ netAssetsMinor: 230_000n, impliedRetainedEarningsMinor: 30_000n });
  });

  it('debits AR to each customer and credits AP to each supplier, where the debt sits', () => {
    const e = openingBalanceEntry({ ...doc, retainedEarningsMinor: 30_000n });
    const ar = e.lines.filter((l) => l.role === 'AR_TRADE');
    expect(ar.map((l) => [l.locationId, l.debitMinor, l.counterpartyKind, l.counterpartyId])).toEqual([
      [TECHIMAN, 300_000n, 'customer', CUST1],
      [SUNYANI, 50_000n, 'customer', CUST2],
    ]);
    const ap = e.lines.filter((l) => l.role === 'AP_TRADE');
    expect(ap.map((l) => [l.locationId, l.creditMinor, l.counterpartyKind, l.counterpartyId])).toEqual([
      [TECHIMAN, 120_000n, 'supplier', SUPP1],
    ]);
    assertBalances('o', e.lines);
    expect(clearingNets(e.lines)).toBe(true);
  });

  it('a stated figure that ignores them is refused with the difference', () => {
    expect(() => openingBalanceEntry({ ...doc, retainedEarningsMinor: 0n })).toThrow(/difference of 30000/);
  });

  it('refuses a receivable or payable that is not positive', () => {
    expect(() => openingBalanceEntry({
      ...doc, receivables: [{ locationId: ROOT, customerId: CUST1, amountMinor: 0n }], payables: [],
      retainedEarningsMinor: -200_000n,
    })).toThrow(/receivable must be positive/);
    expect(() => openingBalanceEntry({
      ...doc, receivables: [], payables: [{ locationId: ROOT, supplierId: SUPP1, amountMinor: -1n }],
      retainedEarningsMinor: -199_999n,
    })).toThrow(/payable must be positive/);
  });

  it('property: with the agreeing figure it balances everywhere, and the controls equal the parties', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ loc: locArb, v: fc.bigInt({ min: 1n, max: 10n ** 12n }) }), { maxLength: 6 }),
      fc.array(fc.record({ loc: locArb, v: fc.bigInt({ min: 1n, max: 10n ** 12n }) }), { maxLength: 6 }),
      fc.bigInt({ min: 0n, max: 10n ** 12n }),
      (rs, ps, capital) => {
        const d = {
          ...doc,
          receivables: rs.map((r, i) => ({ locationId: r.loc, customerId: `c${i}`, amountMinor: r.v })),
          payables: ps.map((p, i) => ({ locationId: p.loc, supplierId: `s${i}`, amountMinor: p.v })),
          statedCapitalMinor: capital,
        };
        const re = openingPosition(d).impliedRetainedEarningsMinor;
        fc.pre(capital > 0n || re !== 0n || rs.length > 0 || ps.length > 0);
        const e = openingBalanceEntry({ ...d, retainedEarningsMinor: re });
        assertBalances('o', e.lines);
        expect(clearingNets(e.lines)).toBe(true);
        expect(net(e.lines, 'AR_TRADE')).toBe(rs.reduce((a, r) => a + r.v, 0n));
        expect(net(e.lines, 'AP_TRADE')).toBe(-ps.reduce((a, p) => a + p.v, 0n));
      },
    ));
  });
});

describe('a receipt recorded straight on the stock ledger (0045)', () => {
  it('Dr Inventory / Cr GRNI where it arrived, naming no supplier', () => {
    const e = directReceiptEntry({ movementId: 'm', businessDate: 'd', locationId: SUNYANI, valueMinor: 10_500n, productCategoryId: CEMENT });
    expect(e.sourceKind).toBe('direct_receipt');
    expect(net(e.lines, 'INVENTORY', SUNYANI)).toBe(10_500n);
    expect(net(e.lines, 'GRNI', SUNYANI)).toBe(-10_500n);
    expect(e.lines.every((l) => l.counterpartyId === undefined)).toBe(true);
    expect(e.lines.find((l) => l.role === 'INVENTORY')?.productCategoryId).toBe(CEMENT);
  });

  it('refuses one with no value', () => {
    expect(() => directReceiptEntry({ movementId: 'm', businessDate: 'd', locationId: ROOT, valueMinor: 0n })).toThrow(UnbalancedRuleError);
  });
});

describe('an opening count recorded after the books opened (0045)', () => {
  it('corrects the opening: Dr Inventory where counted / Cr Retained earnings at head office', () => {
    const e = lateOpeningCountEntry({
      movementId: 'm', postedOn: '2026-08-01', locationId: TECHIMAN, rootLocationId: ROOT, valueMinor: 6_000n,
    });
    expect(e.sourceKind).toBe('late_opening_count');
    expect(e.documentDate).toBe('2026-08-01');
    expect(net(e.lines, 'INVENTORY', TECHIMAN)).toBe(6_000n);
    expect(net(e.lines, 'RETAINED_EARNINGS', ROOT)).toBe(-6_000n);
    // Never this period's profit: no stock-adjustment line.
    expect(e.lines.some((l) => l.role === 'STOCK_ADJ')).toBe(false);
  });

  it('property: balances at every location and the clearing nets, wherever it was counted', () => {
    fc.assert(fc.property(locArb, fc.bigInt({ min: 1n, max: 10n ** 15n }), (loc, v) => {
      const e = lateOpeningCountEntry({ movementId: 'm', postedOn: 'd', locationId: loc, rootLocationId: ROOT, valueMinor: v });
      assertBalances('l', e.lines);
      expect(clearingNets(e.lines)).toBe(true);
      expect(net(e.lines, 'INVENTORY')).toBe(v);
    }));
  });

  it('refuses one with no value', () => {
    expect(() => lateOpeningCountEntry({
      movementId: 'm', postedOn: 'd', locationId: ROOT, rootLocationId: ROOT, valueMinor: -1n,
    })).toThrow(UnbalancedRuleError);
  });
});
