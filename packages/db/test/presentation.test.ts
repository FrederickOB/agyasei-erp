/**
 * THE PRESENTED BALANCE SHEET — the pure half.
 *
 * Three things are held here:
 *  1. Each reclassification moves the right amount to the right line.
 *  2. Profit for the year and earlier years' unclosed result land in equity,
 *     so a mid-year sheet balances without a close.
 *  3. As a PROPERTY: whatever the balances, reclassifying never changes
 *     whether the sheet balances, and a ledger whose lines sum to zero always
 *     produces a balanced sheet. A sheet that does not balance says so and
 *     names the difference; nothing forces it.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  presentBalanceSheet,
  type AccountBalance,
  type CounterpartyBalance,
  type PresentationInput,
} from '../src/posting/presentation.js';

const TILL: AccountBalance = { accountId: 'till', code: '1000', name: 'Till cash', accountType: 'ASSET', controlKind: 'TILL', netDebitMinor: 0n };
const BANK: AccountBalance = { accountId: 'bank', code: '1200', name: 'Bank', accountType: 'ASSET', controlKind: 'BANK', netDebitMinor: 0n };
const AR: AccountBalance = { accountId: 'ar', code: '1400', name: 'Trade receivables', accountType: 'ASSET', controlKind: 'AR', netDebitMinor: 0n };
const INPUT: AccountBalance = { accountId: 'in', code: '1500', name: 'Input tax', accountType: 'ASSET', controlKind: null, netDebitMinor: 0n };
const OUTPUT: AccountBalance = { accountId: 'out', code: '2200', name: 'Output tax', accountType: 'LIABILITY', controlKind: null, netDebitMinor: 0n };
const AP: AccountBalance = { accountId: 'ap', code: '2100', name: 'Trade payables', accountType: 'LIABILITY', controlKind: 'AP', netDebitMinor: 0n };
const RE: AccountBalance = { accountId: 're', code: '3900', name: 'Retained earnings', accountType: 'EQUITY', controlKind: null, netDebitMinor: 0n };

function input(over: Partial<PresentationInput>): PresentationInput {
  return {
    accounts: [],
    receivablesByCounterparty: [],
    taxAccountIds: new Set(['in', 'out']),
    retainedEarningsAccountIds: new Set(['re']),
    priorYearsResultMinor: 0n,
    profitForYearMinor: 0n,
    ...over,
  };
}

const with_ = (a: AccountBalance, net: bigint): AccountBalance => ({ ...a, netDebitMinor: net });
const line = (bs: ReturnType<typeof presentBalanceSheet>, key: string) => bs.lines.find((l) => l.key === key);

describe('profit for the year and retained earnings', () => {
  it('a mid-year ledger balances: this year\'s profit is shown in equity, not left as a gap', () => {
    // Sold 10,000 for cash this year: Dr till 10,000 / Cr revenue 10,000.
    const bs = presentBalanceSheet(input({ accounts: [with_(TILL, 10_000n)], profitForYearMinor: 10_000n }));
    expect(line(bs, 'profit_for_year')!.amountMinor).toBe(10_000n);
    expect(bs.balanced).toBe(true);
    expect(bs.differenceMinor).toBe(0n);
  });

  it('a loss is labelled a loss, and is negative equity', () => {
    const bs = presentBalanceSheet(input({ accounts: [with_(TILL, -300n)], profitForYearMinor: -300n }));
    expect(line(bs, 'profit_for_year')!.label).toBe('Loss for the year');
    expect(bs.equityMinor).toBe(-300n);
    expect(bs.balanced).toBe(true);
  });

  it('earlier years not yet closed are added to the retained earnings account', () => {
    const bs = presentBalanceSheet(input({
      accounts: [with_(TILL, 7_000n), with_(RE, -1_000n)],
      priorYearsResultMinor: 4_000n,
      profitForYearMinor: 2_000n,
    }));
    const re = bs.lines.find((l) => l.kind === 'retained_earnings')!;
    expect(re.accountIds).toEqual(['re']);
    expect(re.amountMinor).toBe(5_000n); // 1,000 already closed + 4,000 not yet
    expect(bs.balanced).toBe(true);
  });

  it('with no retained-earnings account mapped, earlier years appear as their own derived line', () => {
    const bs = presentBalanceSheet(input({
      accounts: [with_(TILL, 4_000n)],
      retainedEarningsAccountIds: new Set(),
      priorYearsResultMinor: 4_000n,
    }));
    const re = bs.lines.find((l) => l.kind === 'retained_earnings')!;
    expect(re.accountIds).toEqual([]);
    expect(re.amountMinor).toBe(4_000n);
    expect(bs.balanced).toBe(true);
  });
});

describe('customers who have paid ahead are a liability', () => {
  it('a customer in credit leaves receivables GROSS and appears as a deposit', () => {
    // Kofi owes 5,000; Ama has paid 1,200 more than she owes. Ledger AR nets to 3,800.
    const ar: CounterpartyBalance[] = [
      { accountId: 'ar', counterpartyId: 'kofi', netDebitMinor: 5_000n },
      { accountId: 'ar', counterpartyId: 'ama', netDebitMinor: -1_200n },
    ];
    const bs = presentBalanceSheet(input({
      accounts: [with_(AR, 3_800n), with_(TILL, 1_200n)],
      receivablesByCounterparty: ar,
      profitForYearMinor: 5_000n,
    }));
    expect(line(bs, 'account:ar')!.amountMinor).toBe(5_000n);
    expect(line(bs, 'customer_deposits')!.amountMinor).toBe(1_200n);
    expect(bs.reclassifications.map((r) => r.kind)).toContain('customer_deposits');
    expect(bs.balanced).toBe(true);
  });

  it('nets one customer across receivable accounts before deciding they are in credit', () => {
    const FEE: AccountBalance = { accountId: 'fee', code: '1450', name: 'Fee receivable', accountType: 'ASSET', controlKind: 'AR', netDebitMinor: 300n };
    const bs = presentBalanceSheet(input({
      accounts: [with_(AR, -200n), FEE, with_(TILL, -100n)],
      receivablesByCounterparty: [
        { accountId: 'ar', counterpartyId: 'kofi', netDebitMinor: -200n },
        { accountId: 'fee', counterpartyId: 'kofi', netDebitMinor: 300n },
      ],
    }));
    // Kofi owes 100 net: not a deposit.
    expect(line(bs, 'customer_deposits')).toBeUndefined();
  });

  it('lines with no counterparty are never treated as a customer', () => {
    const bs = presentBalanceSheet(input({
      accounts: [with_(AR, -50n), with_(TILL, 50n)],
      receivablesByCounterparty: [{ accountId: 'ar', counterpartyId: null, netDebitMinor: -50n }],
    }));
    expect(line(bs, 'customer_deposits')).toBeUndefined();
    expect(line(bs, 'account:ar')!.amountMinor).toBe(-50n);
  });
});

describe('tax is shown net', () => {
  it('output above input is one net liability', () => {
    const bs = presentBalanceSheet(input({
      accounts: [with_(INPUT, 300n), with_(OUTPUT, -1_000n), with_(TILL, 700n)],
    }));
    const t = line(bs, 'net_tax')!;
    expect(t.section).toBe('LIABILITY');
    expect(t.amountMinor).toBe(700n);
    expect([...t.accountIds].sort()).toEqual(['in', 'out']);
    expect(line(bs, 'account:in')).toBeUndefined();
    expect(bs.balanced).toBe(true);
  });

  it('input above output is one net asset', () => {
    const bs = presentBalanceSheet(input({
      accounts: [with_(INPUT, 900n), with_(OUTPUT, -100n), with_(AP, -800n)],
    }));
    const t = line(bs, 'net_tax')!;
    expect(t.section).toBe('ASSET');
    expect(t.amountMinor).toBe(800n);
    expect(bs.balanced).toBe(true);
  });
});

describe('an overdrawn bank is a liability', () => {
  it('moves the bank to liabilities and leaves cash positive', () => {
    const bs = presentBalanceSheet(input({
      accounts: [with_(TILL, 2_000n), with_(BANK, -1_500n)],
      profitForYearMinor: 500n,
    }));
    const od = line(bs, 'overdraft:bank')!;
    expect(od.section).toBe('LIABILITY');
    expect(od.amountMinor).toBe(1_500n);
    expect(bs.assetMinor).toBe(2_000n);
    expect(bs.liabilityMinor).toBe(1_500n);
    expect(bs.balanced).toBe(true);
  });

  it('a bank in debit stays a bank', () => {
    const bs = presentBalanceSheet(input({ accounts: [with_(BANK, 10n)], profitForYearMinor: 10n }));
    expect(line(bs, 'account:bank')!.section).toBe('ASSET');
    expect(bs.reclassifications).toEqual([]);
  });
});

describe('the sheet is never forced to balance', () => {
  it('a ledger that does not sum to zero reports the difference', () => {
    const bs = presentBalanceSheet(input({ accounts: [with_(TILL, 1_000n)], profitForYearMinor: 990n }));
    expect(bs.balanced).toBe(false);
    expect(bs.differenceMinor).toBe(10n);
  });
});

// ---------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------

const money = fc.bigInt({ min: -10_000_000n, max: 10_000_000n });

const ledger = fc
  .record({
    till: money, bank: money, input: money, output: money, ap: money, re: money,
    customers: fc.array(money, { maxLength: 6 }),
    prior: money,
  })
  .map((g) => {
    const arNet = g.customers.reduce((a, b) => a + b, 0n);
    const accounts = [
      with_(TILL, g.till), with_(BANK, g.bank), with_(AR, arNet),
      with_(INPUT, g.input), with_(OUTPUT, g.output), with_(AP, g.ap), with_(RE, g.re),
    ];
    const bsNet = accounts.reduce((a, x) => a + x.netDebitMinor, 0n);
    // Every ledger sums to zero, so Σ(balance-sheet net debit) is the whole
    // P&L result: split it between earlier years and this one.
    return {
      accounts,
      receivablesByCounterparty: g.customers.map((net, i) => ({ accountId: 'ar', counterpartyId: `c${String(i)}`, netDebitMinor: net })),
      priorYearsResultMinor: g.prior,
      profitForYearMinor: bsNet - g.prior,
    };
  });

describe('as a property', () => {
  it('a ledger that sums to zero always presents balanced, whatever is reclassified', () => {
    fc.assert(
      fc.property(ledger, (l) => {
        const bs = presentBalanceSheet(input(l));
        expect(bs.balanced).toBe(true);
        expect(bs.assetMinor).toBe(bs.equityAndLiabilitiesMinor);
      }),
      { numRuns: 500 },
    );
  });

  it('reclassifying never moves the difference: an unbalanced ledger stays exactly as unbalanced', () => {
    fc.assert(
      fc.property(ledger, money, (l, skew) => {
        const bs = presentBalanceSheet(input({ ...l, profitForYearMinor: l.profitForYearMinor - skew }));
        expect(bs.differenceMinor).toBe(skew);
      }),
      { numRuns: 500 },
    );
  });

  it('no customer deposit, overdraft or net-tax line is ever negative', () => {
    fc.assert(
      fc.property(ledger, (l) => {
        const bs = presentBalanceSheet(input(l));
        for (const x of bs.lines) {
          if (x.kind === 'customer_deposits' || x.kind === 'overdraft' || x.kind === 'net_tax') {
            expect(x.amountMinor >= 0n).toBe(true);
          }
        }
      }),
      { numRuns: 500 },
    );
  });
});
