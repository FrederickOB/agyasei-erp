/**
 * THE POSTING RULES — platform code, versioned, and speaking only in ROLES.
 *
 * 05 §5.6.2. A rule takes a settled document and returns the lines it implies.
 * It never names an account: that is the mapping's job (./mapping.ts), and
 * keeping the two apart is what lets a tenant configure its chart without
 * being able to edit how money is recorded.
 *
 * ── EVERY RULE HERE IS A PURE FUNCTION ────────────────────────────────────
 * Document in, lines out. No database, no clock, no resolution. That is what
 * makes the balance property testable exhaustively rather than by example:
 * `assertBalances()` below is called by every rule on its own output, so a
 * rule cannot return an unbalanced set even once, and the same check runs
 * again in Postgres at COMMIT (migration 0015) against the written lines.
 * Three independent chances to catch the same class of error.
 *
 * ── THE RULE THAT GOVERNS THE CONTROL ACCOUNTS ────────────────────────────
 * **The location of a control-account line is a property of the OBLIGATION,
 * not of the person handling the money.** 05 §5.6.2 got this wrong in five
 * rules, and the failure is nastier than an imbalance because nothing detects
 * it: a contractor buys on credit at Techiman and pays twenty days later at
 * Sunyani. Posting `Dr TILL(Sunyani) / Cr AR(Sunyani)` balances per location,
 * both trial balances still sum to zero, and the customer subledger nets out —
 * so credit control sees nothing. But Techiman's AR carries a debit that will
 * never clear and Sunyani's AR carries a permanent credit balance on an asset
 * account. After a year of contractors paying at whichever outlet is nearest
 * the site, every location balance sheet is fiction, and the trial balance —
 * "the single most useful diagnostic in the system" — is blind, because
 * nothing is unbalanced. It is mis-attributed.
 *
 * The correct form adds an inter-location clearing pair, which is why
 * `settlementLines()` exists and why every settlement rule goes through it.
 */

import { allocate, divRound } from '@erp/money';

/** Posting roles this module emits. Platform vocabulary, never a tenant's. */
export type PostingRole =
  | 'TILL_CASH' | 'MOMO_WALLET' | 'BANK' | 'BANK_CHARGES' | 'CASH_IN_TRANSIT' | 'CASH_OVER_SHORT'
  | 'SALES_REVENUE' | 'SALES_DISCOUNT' | 'SALES_RETURNS' | 'OUTPUT_TAX'
  | 'COGS' | 'INVENTORY' | 'INVENTORY_IN_TRANSIT'
  | 'AR_TRADE' | 'INTERLOC_CLEARING' | 'GRNI' | 'AP_TRADE' | 'INPUT_TAX' | 'PPV'
  | 'STOCK_ADJ' | 'DISTRIBUTION_COST' | 'OPERATING_EXPENSE' | 'BAD_DEBT_EXPENSE'
  | 'STAFF_COST_GROSS' | 'STAFF_COST_COMMISSION' | 'STAFF_COST_EMPLOYER_SOCIAL'
  | 'EMPLOYEE_TAX_PAYABLE' | 'EMPLOYEE_SOCIAL_PAYABLE' | 'EMPLOYER_SOCIAL_PAYABLE'
  | 'OTHER_DEDUCTIONS_PAYABLE' | 'NET_PAY_PAYABLE'
  // 0041 — Group B
  | 'STATED_CAPITAL' | 'RETAINED_EARNINGS' | 'CREDIT_LOSS_ALLOWANCE' | 'ACCRUED_LANDED_COSTS'
  | 'TAX_SETTLEMENT_DIFFERENCE'
  // 0042 — Group C (and the 0016 roles it is the first to use)
  | 'LOAN_PAYABLE' | 'INTEREST_EXPENSE' | 'TAX_EXPENSE' | 'TAX_PAYABLE' | 'DIVIDENDS_PAYABLE'
  | 'ASSET_DISPOSAL_GAIN_LOSS' | 'INVENTORY_WRITE_DOWN' | 'INVENTORY_WRITE_DOWN_EXPENSE'
  /**
   * A line that names its account directly (`accountId`): opening balances,
   * manual journals, and fixed assets (whose class names its accounts).
   */
  | 'ACCOUNT';

export interface ProposedLine {
  readonly role: PostingRole;
  /** Whose books this line belongs to. Never optional — an entry balances here. */
  readonly locationId: string;
  readonly debitMinor: bigint;
  readonly creditMinor: bigint;
  readonly counterpartyKind?: 'customer' | 'supplier' | 'employee';
  readonly counterpartyId?: string;
  /** Narrows mapping resolution. Not stored on the line. */
  readonly productCategoryId?: string;
  /** Narrows mapping resolution to an expense category (0040). Not stored. */
  readonly expenseCategoryId?: string;
  readonly productId?: string;
  readonly memo?: string;
  /**
   * Bypasses the mapping and posts to this account. Used where a person or
   * the accountant NAMED the account: opening balances, manual journals, and a
   * fixed-asset class's own accounts. Every other rule speaks in roles.
   */
  readonly accountId?: string;
}

export interface ProposedEntry {
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly documentDate: string;
  readonly lines: readonly ProposedLine[];
}

export class UnbalancedRuleError extends Error {
  readonly code = 'GL_RULE_UNBALANCED';
  constructor(rule: string, detail: string) {
    super(`posting rule ${rule} produced lines that do not balance: ${detail}`);
    this.name = 'UnbalancedRuleError';
  }
}

/**
 * PER LOCATION, not merely in total — the check the database will make again.
 *
 * Failing here rather than at COMMIT means the exception names the RULE, which
 * is the thing a developer can fix, instead of naming an entry id.
 */
export function assertBalances(rule: string, lines: readonly ProposedLine[]): void {
  if (lines.length < 2) {
    throw new UnbalancedRuleError(rule, `${lines.length} line(s); double entry needs at least two`);
  }
  const byLocation = new Map<string, { dr: bigint; cr: bigint }>();
  for (const l of lines) {
    if ((l.debitMinor === 0n) === (l.creditMinor === 0n)) {
      throw new UnbalancedRuleError(
        rule,
        `a line on ${l.role} carries ${l.debitMinor === 0n ? 'neither side' : 'both sides'}`,
      );
    }
    if (l.debitMinor < 0n || l.creditMinor < 0n) {
      throw new UnbalancedRuleError(rule, `a line on ${l.role} carries a negative amount`);
    }
    const at = byLocation.get(l.locationId) ?? { dr: 0n, cr: 0n };
    byLocation.set(l.locationId, {
      dr: at.dr + l.debitMinor,
      cr: at.cr + l.creditMinor,
    });
  }
  for (const [locationId, { dr, cr }] of byLocation) {
    if (dr !== cr) {
      throw new UnbalancedRuleError(rule, `location ${locationId} Dr ${dr} / Cr ${cr}`);
    }
  }
}

/** Drop the lines a rule computed to nil. A zero line carries no information,
 *  and migration 0015's `jl_one_side` refuses one outright. */
function live(lines: readonly ProposedLine[]): ProposedLine[] {
  return lines.filter((l) => l.debitMinor !== 0n || l.creditMinor !== 0n);
}

function dr(
  role: PostingRole,
  locationId: string,
  amount: bigint,
  extra: Partial<ProposedLine> = {},
): ProposedLine {
  return { role, locationId, debitMinor: amount, creditMinor: 0n, ...extra };
}

function cr(
  role: PostingRole,
  locationId: string,
  amount: bigint,
  extra: Partial<ProposedLine> = {},
): ProposedLine {
  return { role, locationId, debitMinor: 0n, creditMinor: amount, ...extra };
}

// ---------------------------------------------------------------------------
// Rules 1, 1b, 2, 3 — a sale
// ---------------------------------------------------------------------------

export interface SaleTaxComponent {
  readonly taxCode: string;
  readonly taxMinor: bigint;
}

/**
 * The posting roles a tender can settle into — the four places money that
 * moved at a counter can land (05 §5.6.2 rules 1 and 2). Mirrors migration
 * 0020's `tm_settlement_role` CHECK on `app.tender_method.posting_role`.
 *
 * Which of them a tenant's "Mobile Money" or "Cheque" uses is the tenant's
 * row, not this module's business: the rule reads the ROLE and nothing else.
 */
export type SettlementRole = 'TILL_CASH' | 'MOMO_WALLET' | 'BANK' | 'AR_TRADE';

/** In a FIXED order, so an entry's line order never depends on row order. */
export const SETTLEMENT_ROLES: readonly SettlementRole[] = ['TILL_CASH', 'MOMO_WALLET', 'BANK', 'AR_TRADE'];

export function isSettlementRole(role: string): role is SettlementRole {
  return (SETTLEMENT_ROLES as readonly string[]).includes(role);
}

/** One way the sale was paid, already resolved to its role. */
export interface SaleTenderPart {
  readonly role: SettlementRole;
  readonly amountMinor: bigint;
}

export interface SaleDocument {
  readonly saleId: string;
  readonly locationId: string;
  readonly businessDate: string;
  /**
   * How the customer paid — FROM `app.sale_tender`, one part per row (the
   * rule aggregates per role). Σ amountMinor must equal the sale's total; the
   * database asserts that at commit (migration 0022) and this rule refuses a
   * document that disagrees rather than balancing it with a plug.
   *
   * Split tender is ordinary: part cash, part momo debits TILL_CASH and
   * MOMO_WALLET separately, so each reconciles against its own statement.
   */
  readonly tenders: readonly SaleTenderPart[];
  /** Counterparty for the AR line. Required when any part is AR_TRADE. */
  readonly customerId?: string | undefined;
  /**
   * Revenue GROSS of discount — `sale_line.line_net_minor` summed. 07 §7.3.2:
   * "the revenue figure is gross of discount and the tax base is net of it",
   * which is why the discount is its own contra line rather than a smaller
   * revenue credit. A manager granting approved overrides all day must not
   * produce books indistinguishable from lower list prices.
   */
  readonly revenueMinor: bigint;
  readonly discountMinor: bigint;
  readonly taxes: readonly SaleTaxComponent[];
  /** Moving weighted average cost of what left the shelf. May be 0n. */
  readonly costMinor: bigint;
  readonly productCategoryId?: string | undefined;
}

/**
 * Rules 1, 1b, 2 and 3 in one function, because they are one entry.
 *
 * Cash, momo, bank and credit differ ONLY in which account takes the debit,
 * which is why §5.6.2 describes rule 2 as "identical to #1 with the cash line
 * swapped". A split tender is the same entry with more than one debit.
 * Revenue is recognised here and not on payment.
 *
 * TAX IS A LIABILITY, NEVER REVENUE (rule 3). One credit per component, from
 * the rate rows in force on the document date — the caller has already priced
 * them; this rule does not compute tax and must never start.
 *
 * The customer is the counterparty of the AR line and ONLY the AR line: a
 * cash sale to a known customer debits the till, not the customer.
 */
export function saleEntry(doc: SaleDocument): ProposedEntry {
  const taxTotal = doc.taxes.reduce((a, t) => a + t.taxMinor, 0n);
  // A NIL DOCUMENT, found by the property test rather than by reasoning: zero
  // revenue, zero discount, no tax, no cost. Every line computes to nothing
  // and there is no entry to make. Refused explicitly and by name, rather than
  // falling through to `assertBalances` complaining about a line count, so
  // that the posting engine's exception says something an operator can act on.
  //
  // This is a real shape, not a hypothetical: it is what a sale rung entirely
  // against zero-priced items produces, and it is what an unauthorised
  // discount to zero produced before that field was bounded.
  if (doc.revenueMinor === 0n && doc.discountMinor === 0n && taxTotal === 0n && doc.costMinor === 0n) {
    throw new UnbalancedRuleError('sale', 'a sale with no revenue, tax, discount or cost has nothing to post');
  }
  // What the customer actually owes, and what `app.sale.total_minor` holds:
  // revenue gross of discount, less the discount, plus tax.
  const totalMinor = doc.revenueMinor - doc.discountMinor + taxTotal;

  const byRole = new Map<SettlementRole, bigint>();
  for (const t of doc.tenders) {
    if (!isSettlementRole(t.role)) {
      // Fail closed: a role this rule does not know where to put is neither
      // dropped (which would unbalance the entry) nor guessed.
      throw new UnbalancedRuleError('sale', `tender role ${String(t.role)} is not a settlement role`);
    }
    if (t.amountMinor < 0n) {
      throw new UnbalancedRuleError('sale', `a tender of ${t.amountMinor} on ${t.role} is negative`);
    }
    byRole.set(t.role, (byRole.get(t.role) ?? 0n) + t.amountMinor);
  }
  let tendered = 0n;
  for (const v of byRole.values()) tendered += v;
  if (tendered !== totalMinor) {
    // No plug, no suspense line: the document disagrees with itself and the
    // exception says so. Migration 0022 makes this unreachable for a sale
    // that committed; the check is here so the rule never depends on that.
    throw new UnbalancedRuleError('sale', `tenders sum to ${tendered} but the sale's total is ${totalMinor}`);
  }
  const onAccount = byRole.get('AR_TRADE') ?? 0n;
  if (onAccount > 0n && doc.customerId === undefined) {
    throw new UnbalancedRuleError('sale', 'an on-account tender with no customer cannot be posted to AR');
  }

  const at = doc.locationId;
  const scope = doc.productCategoryId === undefined ? {} : { productCategoryId: doc.productCategoryId };
  const customer =
    doc.customerId !== undefined
      ? { counterpartyKind: 'customer' as const, counterpartyId: doc.customerId }
      : {};

  const lines = live([
    // Rules 1 and 2: one debit per settlement role, in the catalogue's order.
    ...SETTLEMENT_ROLES.map((role) =>
      dr(role, at, byRole.get(role) ?? 0n, role === 'AR_TRADE' ? customer : {}),
    ),
    // Rule 1b. Contra-income, debited, so gross sales stay recoverable.
    dr('SALES_DISCOUNT', at, doc.discountMinor, scope),
    cr('SALES_REVENUE', at, doc.revenueMinor, scope),
    ...doc.taxes.map((t) => cr('OUTPUT_TAX', at, t.taxMinor, { memo: t.taxCode })),
    // The cost side. Balanced within itself, so a sale of a non-stocked
    // service line simply has no cost pair rather than an unbalanced entry.
    dr('COGS', at, doc.costMinor, scope),
    cr('INVENTORY', at, doc.costMinor, scope),
  ]);

  assertBalances('sale', lines);
  return {
    // Stable across the change from INFERRED to RECORDED tender: a sale that
    // charged an account is a credit sale, exactly as the sweep classified it
    // before tenders existed, so an exception opened under the old inference
    // is resolved by the same (source_kind, source_id) key.
    sourceKind: onAccount > 0n ? 'credit_sale' : 'cash_sale',
    sourceId: doc.saleId,
    documentDate: doc.businessDate,
    lines,
  };
}

// ---------------------------------------------------------------------------
// Voids and returns (migration 0030) — 05 §5.3 and §5.6.2 rule 10
// ---------------------------------------------------------------------------

/**
 * A void or a return, as the ledger needs it. Every figure is a NON-NEGATIVE
 * magnitude of what is being reversed (0030's sign convention); `refunds` are
 * how the money went back, one part per role — Σ must equal the document's
 * total, which the database asserted at commit (SRET0006).
 */
export interface SaleReturnDocument {
  readonly returnId: string;
  readonly kind: 'VOID' | 'RETURN';
  /** The original sale's location: returns are taken there (SRET0001). */
  readonly locationId: string;
  readonly businessDate: string;
  readonly refunds: readonly SaleTenderPart[];
  readonly customerId?: string | undefined;
  readonly revenueMinor: bigint;
  readonly discountMinor: bigint;
  readonly taxes: readonly SaleTaxComponent[];
  /** Cost of what came back. 0n while Q16 has no costing method (see the sweep). */
  readonly costMinor: bigint;
  readonly productCategoryId?: string | undefined;
}

function swapSides(lines: readonly ProposedLine[]): ProposedLine[] {
  return lines.map((l) => ({ ...l, debitMinor: l.creditMinor, creditMinor: l.debitMinor }));
}

/**
 * A VOID is the sale's own entry with the sides swapped — 05 §5.3: "a reversal
 * is generated, never hand-keyed: the same code path, run with the sides
 * swapped". It is computed from the VOID document's figures (which 0030's
 * SRET0014 pins to the original's exactly) rather than by `reverses_entry_id`
 * against the original's journal entry, so a void never waits on its sale's
 * posting and an exception on one cannot strand the other. The statement-
 * level result is the same and is tested: Σ(sale + void) = 0 on every
 * (role, location) pair. Gross sales fall by the voided sale — correct for a
 * sale rung in error, which never happened.
 *
 * A RETURN is rule 10: CONTRA-revenue, so gross sales stay recoverable.
 *
 *   Dr SALES_RETURNS — the revenue reversed, NET of its discount
 *   Dr OUTPUT_TAX    — one line per component, at the amounts charged
 *   Dr INVENTORY / Cr COGS — at cost (0 until Q16)
 *   Cr TILL_CASH / MOMO_WALLET / BANK / AR_TRADE — how the money went back
 *
 * NEEDS AN ACCOUNTANT (CLAUDE.md §2.8): whether a returned line's DISCOUNT
 * should instead credit SALES_DISCOUNT back (keeping SALES_RETURNS gross).
 * Either balances; this rule takes the simpler reading and names it.
 */
export function saleReturnEntry(doc: SaleReturnDocument): ProposedEntry {
  const taxTotal = doc.taxes.reduce((a, t) => a + t.taxMinor, 0n);
  const totalMinor = doc.revenueMinor - doc.discountMinor + taxTotal;
  if (totalMinor === 0n && doc.costMinor === 0n) {
    throw new UnbalancedRuleError('sale_return', 'a return with no value and no cost has nothing to post');
  }
  const byRole = new Map<SettlementRole, bigint>();
  for (const r of doc.refunds) {
    if (!isSettlementRole(r.role)) {
      throw new UnbalancedRuleError('sale_return', `refund role ${String(r.role)} is not a settlement role`);
    }
    if (r.amountMinor < 0n) {
      throw new UnbalancedRuleError('sale_return', `a refund of ${r.amountMinor} on ${r.role} is negative`);
    }
    byRole.set(r.role, (byRole.get(r.role) ?? 0n) + r.amountMinor);
  }
  let refunded = 0n;
  for (const v of byRole.values()) refunded += v;
  if (refunded !== totalMinor) {
    throw new UnbalancedRuleError('sale_return', `refunds sum to ${refunded} but the document's total is ${totalMinor}`);
  }

  if (doc.kind === 'VOID') {
    const original = saleEntry({
      saleId: doc.returnId,
      locationId: doc.locationId,
      businessDate: doc.businessDate,
      tenders: doc.refunds,
      customerId: doc.customerId,
      revenueMinor: doc.revenueMinor,
      discountMinor: doc.discountMinor,
      taxes: doc.taxes,
      costMinor: doc.costMinor,
      productCategoryId: doc.productCategoryId,
    });
    const lines = swapSides(original.lines);
    assertBalances('sale_void', lines);
    return { sourceKind: 'sale_void', sourceId: doc.returnId, documentDate: doc.businessDate, lines };
  }

  const onAccount = byRole.get('AR_TRADE') ?? 0n;
  if (onAccount > 0n && doc.customerId === undefined) {
    throw new UnbalancedRuleError('sale_return', 'an account credit with no customer cannot be posted to AR');
  }
  const at = doc.locationId;
  const scope = doc.productCategoryId === undefined ? {} : { productCategoryId: doc.productCategoryId };
  const customer =
    doc.customerId !== undefined ? { counterpartyKind: 'customer' as const, counterpartyId: doc.customerId } : {};
  const lines = live([
    dr('SALES_RETURNS', at, doc.revenueMinor - doc.discountMinor, scope),
    ...doc.taxes.map((t) => dr('OUTPUT_TAX', at, t.taxMinor, { memo: t.taxCode })),
    dr('INVENTORY', at, doc.costMinor, scope),
    cr('COGS', at, doc.costMinor, scope),
    ...SETTLEMENT_ROLES.map((role) => cr(role, at, byRole.get(role) ?? 0n, role === 'AR_TRADE' ? customer : {})),
  ]);
  assertBalances('sale_return', lines);
  return { sourceKind: 'sale_return', sourceId: doc.returnId, documentDate: doc.businessDate, lines };
}

// ---------------------------------------------------------------------------
// Rules 11 and 11b — closing a till
// ---------------------------------------------------------------------------

/**
 * A closed cash session, as the ledger needs it. Every figure is the SERVER's,
 * frozen on `app.cash_session` at close (migration 0020) — never the device's.
 */
export interface CashSessionCloseDocument {
  readonly sessionId: string;
  /** The outlet whose till this is. Every line lands here. */
  readonly locationId: string;
  readonly businessDate: string;
  /** Cash taken out of the drawer for the bank at close (rule 11). */
  readonly bankedMinor: bigint;
  /**
   * counted − expected (rule 11b). Negative is a SHORTAGE, positive an
   * OVERAGE. A session nobody counted (the midnight auto-close) has no
   * variance; the caller passes 0n, never a guess.
   */
  readonly varianceMinor: bigint;
}

/**
 * Rules 11 (leg 1) and 11b in ONE entry, because the close is one document
 * (05 §5.2.4) and both halves are facts about the same drawer at the same
 * moment.
 *
 *   Rule 11  — cash leaves the till for the bank:  Dr CASH_IN_TRANSIT / Cr TILL_CASH.
 *              A real asset in a real place. Leg 2 (rule 11a) — the bank
 *              credits the account — clears it, and is bank reconciliation's
 *              document, not the till's.
 *   Rule 11b — the count disagrees with what the drawer should hold:
 *              short:  Dr CASH_OVER_SHORT / Cr TILL_CASH
 *              over:   Dr TILL_CASH       / Cr CASH_OVER_SHORT   (the sign reverses)
 *
 * All at the counting location: a till count is an outlet activity (§5.6.2).
 * This rule does not compute the variance — the close did, and froze it.
 */
export function cashSessionCloseEntry(doc: CashSessionCloseDocument): ProposedEntry {
  if (doc.bankedMinor < 0n) {
    throw new UnbalancedRuleError('cash_session_close', `banked ${doc.bankedMinor} is negative`);
  }
  if (doc.bankedMinor === 0n && doc.varianceMinor === 0n) {
    throw new UnbalancedRuleError(
      'cash_session_close',
      'a till closed with nothing banked and no variance has nothing to post',
    );
  }
  const at = doc.locationId;
  const short = doc.varianceMinor < 0n ? -doc.varianceMinor : 0n;
  const over = doc.varianceMinor > 0n ? doc.varianceMinor : 0n;

  const lines = live([
    // Rule 11, leg 1.
    dr('CASH_IN_TRANSIT', at, doc.bankedMinor),
    cr('TILL_CASH', at, doc.bankedMinor, { memo: 'banked at close' }),
    // Rule 11b — a shortage.
    dr('CASH_OVER_SHORT', at, short),
    cr('TILL_CASH', at, short, { memo: 'count short' }),
    // Rule 11b — an overage.
    dr('TILL_CASH', at, over, { memo: 'count over' }),
    cr('CASH_OVER_SHORT', at, over),
  ]);

  assertBalances('cash_session_close', lines);
  return {
    sourceKind: 'cash_session_close',
    sourceId: doc.sessionId,
    documentDate: doc.businessDate,
    lines,
  };
}

// ---------------------------------------------------------------------------
// Rule 4 — a payment received against AR
// ---------------------------------------------------------------------------

export interface PaymentDocument {
  readonly paymentId: string;
  readonly businessDate: string;
  /** Where the money was physically handed over. */
  readonly receivingLocationId: string;
  /**
   * Where the OBLIGATION lives — the location whose AR this settles. The
   * subledger must return this with each allocation; without it the ledger
   * cannot post rule 4 correctly and nothing downstream can tell.
   */
  readonly obligationLocationId: string;
  readonly customerId: string;
  readonly amountMinor: bigint;
  readonly instrument: 'CASH' | 'MOMO' | 'BANK';
  /** What the provider kept. Momo receipts arrive net; revenue is the gross. */
  readonly chargeMinor?: bigint;
}

const INSTRUMENT_ROLE: Record<PaymentDocument['instrument'], PostingRole> = {
  CASH: 'TILL_CASH',
  MOMO: 'MOMO_WALLET',
  BANK: 'BANK',
};

/**
 * Settlement, not revenue — and it clears the AR WHERE THE OBLIGATION WAS
 * CREATED.
 *
 * When receipt and obligation share a location the clearing pair is omitted
 * and this is two lines, exactly as §5.6.2 says. When they differ, four:
 *
 *   Dr TILL(receiving)            Cr INTERLOC_CLEARING(receiving)
 *   Dr INTERLOC_CLEARING(oblig.)  Cr AR_TRADE(obligation)
 *
 * Both locations balance, Σ INTERLOC_CLEARING is still zero across the
 * tenant, and Techiman's AR clears at Techiman.
 *
 * Rule 4b rides along: a provider charge is an EXPENSE, not a discount. The
 * customer paid 1,000 and 995 landed; AR clears by 1,000 and the 5 is
 * `BANK_CHARGES`. Getting this wrong makes momo never reconcile.
 */
export function paymentEntry(doc: PaymentDocument): ProposedEntry {
  const charge = doc.chargeMinor ?? 0n;
  if (charge < 0n || charge > doc.amountMinor) {
    throw new UnbalancedRuleError('payment', `charge ${charge} is not within the amount ${doc.amountMinor}`);
  }
  const netReceived = doc.amountMinor - charge;
  const rx = doc.receivingLocationId;
  const ob = doc.obligationLocationId;
  const customer = { counterpartyKind: 'customer' as const, counterpartyId: doc.customerId };

  const lines =
    rx === ob
      ? live([
          dr(INSTRUMENT_ROLE[doc.instrument], rx, netReceived),
          dr('BANK_CHARGES', rx, charge),
          cr('AR_TRADE', ob, doc.amountMinor, customer),
        ])
      : live([
          dr(INSTRUMENT_ROLE[doc.instrument], rx, netReceived),
          dr('BANK_CHARGES', rx, charge),
          cr('INTERLOC_CLEARING', rx, doc.amountMinor),
          dr('INTERLOC_CLEARING', ob, doc.amountMinor),
          cr('AR_TRADE', ob, doc.amountMinor, customer),
        ]);

  assertBalances('payment', lines);
  return {
    sourceKind: 'customer_payment',
    sourceId: doc.paymentId,
    documentDate: doc.businessDate,
    lines,
  };
}

// ---------------------------------------------------------------------------
// Rules 7 / 7b — a stock adjustment
// ---------------------------------------------------------------------------

export interface StockAdjustmentDocument {
  readonly movementId: string;
  readonly businessDate: string;
  readonly locationId: string;
  /** Tenant-editable reason code. Selects the account VIA THE MAPPING — this
   *  rule never branches on it (CLAUDE.md §2.9). */
  readonly reasonCode: string;
  /** Signed: negative is a shortage, positive an overage. */
  readonly valueMinor: bigint;
  readonly productCategoryId?: string;
}

export function stockAdjustmentEntry(doc: StockAdjustmentDocument): ProposedEntry {
  if (doc.valueMinor === 0n) {
    throw new UnbalancedRuleError('stock_adjustment', 'a nil adjustment has nothing to post');
  }
  const at = doc.locationId;
  const scope = doc.productCategoryId === undefined ? {} : { productCategoryId: doc.productCategoryId };
  const magnitude = doc.valueMinor < 0n ? -doc.valueMinor : doc.valueMinor;

  const lines =
    doc.valueMinor < 0n
      ? // Rule 7 — shortage. The loss is an expense; stock falls.
        live([
          dr('STOCK_ADJ', at, magnitude, { ...scope, memo: doc.reasonCode }),
          cr('INVENTORY', at, magnitude, scope),
        ])
      : // Rule 7b — overage.
        live([
          dr('INVENTORY', at, magnitude, scope),
          cr('STOCK_ADJ', at, magnitude, { ...scope, memo: doc.reasonCode }),
        ]);

  assertBalances('stock_adjustment', lines);
  return {
    sourceKind: 'stock_adjustment',
    sourceId: doc.movementId,
    documentDate: doc.businessDate,
    lines,
  };
}

// ---------------------------------------------------------------------------
// Rules 6 / 6b — an inter-location transfer
// ---------------------------------------------------------------------------

export interface TransferDocument {
  readonly transferId: string;
  readonly businessDate: string;
  readonly fromLocationId: string;
  readonly toLocationId: string;
  /** At the SENDING location's moving average. */
  readonly costMinor: bigint;
  readonly productCategoryId?: string;
}

/**
 * Despatch and receipt, as one entry across two locations.
 *
 * **No income account is touched, at either end.** That is the structural half
 * of §5.6.3's guarantee that moving stock between outlets cannot inflate
 * consolidated revenue — the report-side half is a separate check.
 */
export function transferEntry(doc: TransferDocument): ProposedEntry {
  if (doc.fromLocationId === doc.toLocationId) {
    throw new UnbalancedRuleError('transfer', 'a transfer to the same location is not a transfer');
  }
  const scope = doc.productCategoryId === undefined ? {} : { productCategoryId: doc.productCategoryId };
  const lines = live([
    // Rule 6 — despatch.
    dr('INTERLOC_CLEARING', doc.fromLocationId, doc.costMinor),
    cr('INVENTORY', doc.fromLocationId, doc.costMinor, scope),
    // Rule 6b — receipt.
    dr('INVENTORY_IN_TRANSIT', doc.toLocationId, doc.costMinor, scope),
    cr('INTERLOC_CLEARING', doc.toLocationId, doc.costMinor),
  ]);

  assertBalances('transfer', lines);
  return {
    sourceKind: 'stock_transfer',
    sourceId: doc.transferId,
    documentDate: doc.businessDate,
    lines,
  };
}

/**
 * A RECEIPT recorded straight on the stock ledger, not as a goods receipt
 * (0045). Goods came in; nobody has billed them yet:
 *
 *   Dr INVENTORY   where it arrived
 *   Cr GRNI        where it arrived — cleared when a supplier invoice is
 *                  matched to it, exactly as a goods receipt's is
 *
 * No supplier is named: the stock ledger does not carry one. The invoice
 * that bills it names the supplier.
 */
export interface DirectReceiptDocument {
  readonly movementId: string;
  readonly businessDate: string;
  readonly locationId: string;
  readonly valueMinor: bigint;
  readonly productCategoryId?: string;
}

export function directReceiptEntry(doc: DirectReceiptDocument): ProposedEntry {
  if (doc.valueMinor <= 0n) throw new UnbalancedRuleError('direct_receipt', 'a receipt must carry a positive value');
  const scope = doc.productCategoryId === undefined ? {} : { productCategoryId: doc.productCategoryId };
  const memo = 'received without a goods receipt';
  const lines = live([
    dr('INVENTORY', doc.locationId, doc.valueMinor, { ...scope, memo }),
    cr('GRNI', doc.locationId, doc.valueMinor, { memo }),
  ]);
  assertBalances('direct_receipt', lines);
  return { sourceKind: 'direct_receipt', sourceId: doc.movementId, documentDate: doc.businessDate, lines };
}

/**
 * An OPENING count the opening position did not include (0045) — counted
 * after the books opened, or recorded offline and synced afterwards. The
 * stock was there on the opening day, so it corrects the OPENING position,
 * not this period's profit:
 *
 *   Dr INVENTORY          where it was counted
 *   Cr RETAINED_EARNINGS  at head office, as the opening position's equity was
 *
 * Dated no earlier than the opening position itself. NEEDS AN ACCOUNTANT
 * (§2.8): some will want a material late count shown as a prior-period
 * adjustment, others as a stock gain.
 */
export interface LateOpeningCountDocument {
  readonly movementId: string;
  /** The later of the count's own date and the opening position's. */
  readonly postedOn: string;
  readonly locationId: string;
  readonly rootLocationId: string;
  readonly valueMinor: bigint;
  readonly productCategoryId?: string;
}

export function lateOpeningCountEntry(doc: LateOpeningCountDocument): ProposedEntry {
  if (doc.valueMinor <= 0n) throw new UnbalancedRuleError('late_opening_count', 'an opening count must carry a positive value');
  const scope = doc.productCategoryId === undefined ? {} : { productCategoryId: doc.productCategoryId };
  const memo = 'opening count recorded after the books opened';
  const kept = withClearing(live([
    dr('INVENTORY', doc.locationId, doc.valueMinor, { ...scope, memo }),
    cr('RETAINED_EARNINGS', doc.rootLocationId, doc.valueMinor, { memo }),
  ]), doc.rootLocationId);
  assertBalances('late_opening_count', kept);
  return { sourceKind: 'late_opening_count', sourceId: doc.movementId, documentDate: doc.postedOn, lines: kept };
}

/**
 * ONE HALF of a transfer, posted on its own (0043).
 *
 * The stock ledger records a transfer as two independent movements — a
 * TRANSFER_OUT where it left and a TRANSFER_IN where it arrived, each written
 * by a different person, often days apart and on different devices — and
 * nothing links the two. So each half posts alone, through ONE in-transit
 * account held at the head office:
 *
 *   despatch  Dr INVENTORY_IN_TRANSIT (head office) / Cr INVENTORY (sender)
 *   receipt   Dr INVENTORY (receiver) / Cr INVENTORY_IN_TRANSIT (head office)
 *
 * with inter-location clearing so each location's books balance. What is on
 * the road is the in-transit balance. If it is not zero when nothing is on
 * the road, the two halves were valued differently or stock was lost between
 * them — which is exactly what an accountant should see, not have netted away.
 *
 * As with `transferEntry`, no income account is touched at either end.
 */
export interface TransferHalfDocument {
  readonly movementId: string;
  readonly businessDate: string;
  readonly direction: 'OUT' | 'IN';
  /** Where the stock left (OUT) or arrived (IN). */
  readonly locationId: string;
  /** The head office, which holds what is in transit. */
  readonly rootLocationId: string;
  /** The half's value, a magnitude. */
  readonly costMinor: bigint;
  readonly productCategoryId?: string;
}

export function transferHalfEntry(doc: TransferHalfDocument): ProposedEntry {
  if (doc.costMinor <= 0n) {
    throw new UnbalancedRuleError('stock_transfer', 'a transfer half must carry a positive value');
  }
  const scope = doc.productCategoryId === undefined ? {} : { productCategoryId: doc.productCategoryId };
  const at = doc.locationId;
  const hub = doc.rootLocationId;
  const memo = doc.direction === 'OUT' ? 'despatched' : 'received';
  const lines =
    doc.direction === 'OUT'
      ? [dr('INVENTORY_IN_TRANSIT', hub, doc.costMinor, { ...scope, memo }), cr('INVENTORY', at, doc.costMinor, { ...scope, memo })]
      : [dr('INVENTORY', at, doc.costMinor, { ...scope, memo }), cr('INVENTORY_IN_TRANSIT', hub, doc.costMinor, { ...scope, memo })];
  const kept = withClearing(live(lines), hub);
  assertBalances('stock_transfer', kept);
  return { sourceKind: 'stock_transfer', sourceId: doc.movementId, documentDate: doc.businessDate, lines: kept };
}

// ---------------------------------------------------------------------------
// Rule 9 — payroll, from the figures the bureau returned
// ---------------------------------------------------------------------------

/**
 * One employee's line in a pay period. EVERY `bureau*` figure below arrived
 * from the bureau; this module reads them and never derives one.
 */
export interface PayrollLine {
  readonly employeeId: string;
  /** The employee's OWN location. Rule 9b needs a clearing pair when somebody
   *  else pays them, precisely because the cost was raised here. */
  readonly locationId: string;
  /** base + overtime + allowances. Commission is its own line below. */
  readonly nonCommissionGrossMinor: bigint;
  readonly commissionMinor: bigint;
  readonly bureauEmployeeTaxMinor: bigint;
  readonly bureauEmployeeSocialMinor: bigint;
  readonly bureauOtherDeductionsMinor: bigint;
  readonly bureauEmployerSocialMinor: bigint;
  readonly bureauNetPayMinor: bigint;
}

export interface PayrollDocument {
  readonly payPeriodId: string;
  readonly businessDate: string;
  readonly lines: readonly PayrollLine[];
}

/**
 * Rule 9 — the payroll journal.
 *
 * EVERY CREDIT AMOUNT IS A BUREAU FIGURE. Nothing here computes a withholding,
 * and CLAUDE.md §2.4 makes that categorical in every jurisdiction. What this
 * function does is book numbers somebody else produced, which is exactly what
 * a ledger is for.
 *
 * THE EMPLOYER CONTRIBUTION IS A COMPANY EXPENSE and gets both an expense line
 * and its own payable — it is not an employee deduction and must not be netted
 * into one. Reading §2.4 as "so we do not need an employer social security
 * account" is a misreading: the prohibition is on computing the figure, not on
 * booking it, and omitting the account understates staff costs against the
 * model's per-outlet baselines.
 *
 * A PLEASING CONSEQUENCE OF THE SHAPE: this entry balances if and only if
 *
 *   gross === employee tax + employee social + other deductions + net pay
 *
 * for every employee — the bureau's own identity, which the import already
 * validated. So a file that slipped through validation cannot post: the
 * imbalance is caught by `assertBalances` here and again by Postgres at
 * COMMIT. The employer contribution appears on both sides and cancels, which
 * is what makes it a pass-through rather than a deduction.
 */
export function payrollEntry(doc: PayrollDocument): ProposedEntry {
  if (doc.lines.length === 0) {
    throw new UnbalancedRuleError('payroll', 'a pay period with no employees has nothing to post');
  }
  const lines: ProposedLine[] = [];
  for (const l of doc.lines) {
    const who = { counterpartyKind: 'employee' as const, counterpartyId: l.employeeId };
    lines.push(
      dr('STAFF_COST_GROSS', l.locationId, l.nonCommissionGrossMinor, who),
      dr('STAFF_COST_COMMISSION', l.locationId, l.commissionMinor, who),
      dr('STAFF_COST_EMPLOYER_SOCIAL', l.locationId, l.bureauEmployerSocialMinor, who),
      cr('EMPLOYEE_TAX_PAYABLE', l.locationId, l.bureauEmployeeTaxMinor),
      cr('EMPLOYEE_SOCIAL_PAYABLE', l.locationId, l.bureauEmployeeSocialMinor),
      cr('OTHER_DEDUCTIONS_PAYABLE', l.locationId, l.bureauOtherDeductionsMinor),
      cr('EMPLOYER_SOCIAL_PAYABLE', l.locationId, l.bureauEmployerSocialMinor),
      cr('NET_PAY_PAYABLE', l.locationId, l.bureauNetPayMinor, who),
    );
  }

  const kept = live(lines);
  assertBalances('payroll', kept);
  return {
    sourceKind: 'payroll',
    sourceId: doc.payPeriodId,
    documentDate: doc.businessDate,
    lines: kept,
  };
}

// ---------------------------------------------------------------------------
// Rule 5 — goods received (spec P6), with the supplier's tax (0040)
// ---------------------------------------------------------------------------

export interface GoodsReceiptLineValue {
  /** Selects the INVENTORY (or expense) account via the mapping. */
  readonly productCategoryId?: string | undefined;
  /**
   * False for a NON_STOCKED product: bought, but never on a shelf, so there
   * is no stock to carry it and its cost is an expense when it arrives.
   */
  readonly stocked: boolean;
  /** `line_net_minor` — what the supplier INVOICED, ex-tax. GRNI owes this. */
  readonly netMinor: bigint;
  /**
   * What ENTERED STOCK at cost — `qty_stock × stock_unit_cost_e4`, rounded
   * once, half-up, exactly as receiving.ts values the movement. INVENTORY
   * carries THIS, so the ledger agrees with the stock valuation to the
   * pesewa. Ignored for a non-stocked line.
   */
  readonly stockValueMinor: bigint;
}

export interface GoodsReceiptTax {
  readonly taxCode: string;
  readonly taxMinor: bigint;
  /** Snapshotted from the pack when the receipt was recorded. */
  readonly inputDeductible: boolean;
}

export interface GoodsReceiptDocument {
  readonly receiptId: string;
  readonly locationId: string;
  readonly businessDate: string;
  readonly supplierId: string;
  readonly lines: readonly GoodsReceiptLineValue[];
  /** Empty when capture was off, or the supplier charged none. */
  readonly taxes: readonly GoodsReceiptTax[];
}

/** Largest-remainder split that also accepts all-zero weights (everything to the first). */
function share(amount: bigint, weights: readonly bigint[]): bigint[] {
  if (amount === 0n) return weights.map(() => 0n);
  if (weights.every((w) => w === 0n)) return weights.map((_, i) => (i === 0 ? amount : 0n));
  return allocate(amount, weights);
}

/**
 * Goods received — spec P6, with the supplier's tax.
 *
 *   Dr INVENTORY          value that entered stock, per product category
 *   Dr / Cr PPV           invoiced value − value that entered stock
 *   Dr OPERATING_EXPENSE  a NON_STOCKED line: bought, never stocked
 *   Dr INPUT_TAX          each input-deductible tax, per code
 *   Cr GRNI               everything the supplier's invoice will ask for
 *
 * STOCK ENTERS AT WHAT IT COST. That is a fact at receipt whatever costing
 * method the accountant chooses (Q16 decides how cost LEAVES stock, not how it
 * arrives).
 *
 * THE VARIANCE is the residual receiving.ts already reports on every line —
 * `conversionResidualMinor`, "REPORTED so Phase 3's GL can post it as a
 * purchase price variance; nothing here absorbs it". It is non-zero when the
 * yard counted more or less than the supplier invoiced, or when a cost per
 * tonne does not divide evenly into a cost per bar. Positive (invoiced more
 * than entered stock) is a debit; negative a credit. NEEDS AN ACCOUNTANT
 * (§2.8): a SHORT delivery may be better read as a claim on the supplier than
 * as a variance; the rule books what the receipt's own design names.
 *
 * THE SUPPLIER'S TAX, two ways:
 *   · input-deductible (the pack says so) → Dr INPUT_TAX. Reclaimable, so an
 *     asset, never part of what the goods cost.
 *   · not deductible → part of what was paid for the goods (IFRS for SMEs
 *     13.6), split across the receipt's lines by invoiced value and added to
 *     their inventory (or expense) debit.
 * Input tax is recognised at receipt because the receipt carries the
 * supplier's tax invoice number (the contract requires one when there is tax).
 * NEEDS AN ACCOUNTANT (§2.8): confirm that timing.
 */
export function goodsReceiptEntry(doc: GoodsReceiptDocument): ProposedEntry {
  for (const l of doc.lines) {
    if (l.netMinor < 0n || l.stockValueMinor < 0n) {
      throw new UnbalancedRuleError('goods_receipt', 'a receipt line carries a negative value');
    }
  }
  for (const t of doc.taxes) {
    if (t.taxMinor <= 0n) throw new UnbalancedRuleError('goods_receipt', `tax ${t.taxCode} of ${t.taxMinor} is not positive`);
  }
  // One bucket per (stocked?, category), in a FIXED order so an entry's line
  // order never depends on the order rows were read.
  const buckets = new Map<string, { stocked: boolean; category: string; net: bigint; stock: bigint }>();
  for (const l of doc.lines) {
    const category = l.productCategoryId ?? '';
    const k = `${l.stocked ? 'S' : 'N'}|${category}`;
    const b = buckets.get(k) ?? { stocked: l.stocked, category, net: 0n, stock: 0n };
    b.net += l.netMinor;
    b.stock += l.stocked ? l.stockValueMinor : 0n;
    buckets.set(k, b);
  }
  const ordered = [...buckets.keys()].sort().map((k) => buckets.get(k)!);
  const netTotal = ordered.reduce((a, b) => a + b.net, 0n);
  const taxTotal = doc.taxes.reduce((a, t) => a + t.taxMinor, 0n);
  const stockTotal = ordered.reduce((a, b) => a + b.stock, 0n);
  if (netTotal === 0n && taxTotal === 0n && stockTotal === 0n) {
    throw new UnbalancedRuleError('goods_receipt', 'a receipt with no value and no tax has nothing to post');
  }
  if (ordered.length === 0) {
    throw new UnbalancedRuleError('goods_receipt', 'a receipt with tax but no lines has nowhere to put it');
  }
  const capitalised = doc.taxes.filter((t) => !t.inputDeductible).reduce((a, t) => a + t.taxMinor, 0n);
  const extra = share(capitalised, ordered.map((b) => b.net));

  const at = doc.locationId;
  const supplier = { counterpartyKind: 'supplier' as const, counterpartyId: doc.supplierId };
  const lines: ProposedLine[] = [];
  ordered.forEach((b, i) => {
    const scope = b.category === '' ? {} : { productCategoryId: b.category };
    if (b.stocked) {
      lines.push(dr('INVENTORY', at, b.stock + extra[i]!, scope));
      const residual = b.net - b.stock;
      if (residual > 0n) lines.push(dr('PPV', at, residual, scope));
      if (residual < 0n) lines.push(cr('PPV', at, -residual, scope));
    } else {
      lines.push(dr('OPERATING_EXPENSE', at, b.net + extra[i]!, { ...scope, memo: 'non-stocked purchase' }));
    }
  });
  for (const t of doc.taxes) {
    if (t.inputDeductible) lines.push(dr('INPUT_TAX', at, t.taxMinor, { memo: t.taxCode }));
  }
  lines.push(cr('GRNI', at, netTotal + taxTotal, supplier));

  const kept = live(lines);
  assertBalances('goods_receipt', kept);
  return { sourceKind: 'goods_receipt', sourceId: doc.receiptId, documentDate: doc.businessDate, lines: kept };
}

// ---------------------------------------------------------------------------
// Expenses (0033) — spec P13, paid at once
// ---------------------------------------------------------------------------

/** Where an expense's money came from, in the expense's own vocabulary. */
export type ExpensePaidFrom = 'CASH' | 'BANK' | 'MOBILE_MONEY' | 'OTHER';

const PAID_FROM_ROLE: Partial<Record<ExpensePaidFrom, PostingRole>> = {
  CASH: 'TILL_CASH',
  BANK: 'BANK',
  MOBILE_MONEY: 'MOMO_WALLET',
};

export interface ExpenseDocument {
  readonly expenseId: string;
  /** The expense's location, or the tenant's root location for "the whole business". */
  readonly locationId: string;
  readonly businessDate: string;
  readonly expenseCategoryId: string;
  readonly amountMinor: bigint;
  readonly paidFrom: ExpensePaidFrom;
}

/**
 * An expense, paid: `Dr OPERATING_EXPENSE / Cr TILL_CASH | BANK | MOMO_WALLET`.
 *
 * The CATEGORY chooses the expense account through the mapping (rent to rent,
 * fuel to transport); this rule never reads the category's name (CLAUDE.md
 * §2.9). Recorded expenses are settled payments by definition (0033), so there
 * is no payable here — a bill owed is a supplier invoice, which is spec P7.
 *
 * `OTHER` is refused rather than guessed: "paid from other" names no account
 * the money left, and booking it to any one of them would put a hole in that
 * account's reconciliation. It opens an exception a person can resolve.
 */
export function expenseEntry(doc: ExpenseDocument): ProposedEntry {
  if (doc.amountMinor <= 0n) {
    throw new UnbalancedRuleError('expense', `an expense of ${doc.amountMinor} is not positive`);
  }
  const role = PAID_FROM_ROLE[doc.paidFrom];
  if (role === undefined) {
    throw new UnbalancedRuleError(
      'expense',
      `paid from ${doc.paidFrom}: the ledger cannot tell which account the money left — record it as cash, bank or mobile money`,
    );
  }
  const lines = [
    dr('OPERATING_EXPENSE', doc.locationId, doc.amountMinor, { expenseCategoryId: doc.expenseCategoryId }),
    cr(role, doc.locationId, doc.amountMinor),
  ];
  assertBalances('expense', lines);
  return { sourceKind: 'expense', sourceId: doc.expenseId, documentDate: doc.businessDate, lines };
}

/**
 * An expense voided in error (0033) — the expense's own entry, sides swapped,
 * dated as the expense was: it was recorded wrongly and never happened, which
 * is the sale-void reading (05 §5.3). Computed from the expense rather than by
 * reversing its journal entry, so a void never waits on its expense's posting.
 */
export function expenseVoidEntry(voidId: string, expense: ExpenseDocument): ProposedEntry {
  const original = expenseEntry(expense);
  const lines = swapSides(original.lines);
  assertBalances('expense_void', lines);
  return { sourceKind: 'expense_void', sourceId: voidId, documentDate: expense.businessDate, lines };
}

// ---------------------------------------------------------------------------
// A receivable written off (credit_entry WRITE_OFF)
// ---------------------------------------------------------------------------

export interface WriteOffDocument {
  readonly creditEntryId: string;
  /** The location whose receivable this is — where the charge was raised. */
  readonly obligationLocationId: string;
  readonly businessDate: string;
  readonly customerId: string;
  /** The amount written off, as a positive magnitude. */
  readonly amountMinor: bigint;
}

/**
 * `Dr BAD_DEBT_EXPENSE / Cr AR_TRADE`, at the OBLIGATION's location — the
 * control-account rule at the top of this file: a receivable clears where it
 * was created.
 *
 * Direct write-off, because there is no credit-loss allowance yet (spec P18).
 * NEEDS AN ACCOUNTANT (§2.8): once an allowance exists, a write-off is charged
 * against it (`Dr AR_ALLOWANCE`) rather than to expense a second time.
 */
export function writeOffEntry(doc: WriteOffDocument): ProposedEntry {
  if (doc.amountMinor <= 0n) {
    throw new UnbalancedRuleError('write_off', `a write-off of ${doc.amountMinor} is not positive`);
  }
  const at = doc.obligationLocationId;
  const lines = [
    dr('BAD_DEBT_EXPENSE', at, doc.amountMinor),
    cr('AR_TRADE', at, doc.amountMinor, { counterpartyKind: 'customer', counterpartyId: doc.customerId }),
  ];
  assertBalances('write_off', lines);
  return { sourceKind: 'credit_write_off', sourceId: doc.creditEntryId, documentDate: doc.businessDate, lines };
}

/**
 * Σ INTERLOC_CLEARING across an entry is zero.
 *
 * Exported because it is an invariant of the whole LEDGER, not of one rule:
 * every clearing line raised anywhere must be cleared somewhere, and a
 * tenant-wide non-zero balance means a location's books are carrying somebody
 * else's money. §5.9.2 makes it a close gate; this is the per-entry half.
 */
export function clearingNets(lines: readonly ProposedLine[]): boolean {
  let net = 0n;
  for (const l of lines) {
    if (l.role === 'INTERLOC_CLEARING') net += l.debitMinor - l.creditMinor;
  }
  return net === 0n;
}

// ===========================================================================
// GROUP B (0041) — settlements, accruals and the opening position
// ===========================================================================

/** Where a payment's money left, in the payment's own vocabulary. */
export type PaidFrom = 'BANK' | 'MOBILE_MONEY' | 'CASH';

const PAID_FROM: Record<PaidFrom, PostingRole> = {
  BANK: 'BANK',
  MOBILE_MONEY: 'MOMO_WALLET',
  CASH: 'TILL_CASH',
};

/** A positive amount on its natural side, a negative one on the other. */
function signed(role: PostingRole, locationId: string, debitPositive: bigint, extra: Partial<ProposedLine> = {}): ProposedLine {
  return debitPositive >= 0n ? dr(role, locationId, debitPositive, extra) : cr(role, locationId, -debitPositive, extra);
}

/**
 * Balance every location other than `hub` through INTERLOC_CLEARING, and the
 * hub with the opposite sum.
 *
 * The control-account rule at the top of this file, made general: a document
 * that clears obligations raised at several locations debits or credits each
 * one WHERE IT WAS RAISED, and the money moves through clearing to the one
 * place it actually left (or arrived). If the lines balance in total the hub
 * balances too; if they do not, `assertBalances` names the hub.
 */
function withClearing(lines: readonly ProposedLine[], hub: string): ProposedLine[] {
  const net = new Map<string, bigint>();
  for (const l of lines) net.set(l.locationId, (net.get(l.locationId) ?? 0n) + l.debitMinor - l.creditMinor);
  const out = [...lines];
  let toHub = 0n;
  for (const loc of [...net.keys()].sort()) {
    if (loc === hub) continue;
    const d = net.get(loc)!;
    if (d === 0n) continue;
    out.push(signed('INTERLOC_CLEARING', loc, -d));
    toHub += d;
  }
  if (toHub !== 0n) out.push(signed('INTERLOC_CLEARING', hub, toHub));
  return live(out);
}

// ---------------------------------------------------------------------------
// A payroll liability paid
// ---------------------------------------------------------------------------

export type PayrollLiability = 'NET_PAY' | 'EMPLOYEE_TAX' | 'SOCIAL_SECURITY' | 'OTHER_DEDUCTIONS';

/**
 * The payable roles one payment clears. Social security is remitted as ONE
 * payment covering the employee's and the employer's share, so it clears both
 * payables; every figure on them came from the bureau (CLAUDE.md §2.4).
 */
export const PAYROLL_LIABILITY_ROLES: Record<PayrollLiability, readonly PostingRole[]> = {
  NET_PAY: ['NET_PAY_PAYABLE'],
  EMPLOYEE_TAX: ['EMPLOYEE_TAX_PAYABLE'],
  SOCIAL_SECURITY: ['EMPLOYEE_SOCIAL_PAYABLE', 'EMPLOYER_SOCIAL_PAYABLE'],
  OTHER_DEDUCTIONS: ['OTHER_DEDUCTIONS_PAYABLE'],
};

/** One amount the posted pay period owes, where it was raised. */
export interface PayrollOwed {
  readonly locationId: string;
  readonly role: PostingRole;
  readonly amountMinor: bigint;
  /** Net pay is owed to a person; the remittances are owed to an authority. */
  readonly employeeId?: string | undefined;
}

export interface PayrollPaymentDocument {
  readonly paymentId: string;
  readonly paidOn: string;
  readonly payingLocationId: string;
  readonly paidFrom: PaidFrom;
  readonly liability: PayrollLiability;
  /** From the bureau's figures on the pay period — never typed by a person. */
  readonly owed: readonly PayrollOwed[];
}

/**
 * `Dr <payable>` at each employee's location / `Cr BANK | MOMO_WALLET |
 * TILL_CASH` where the money left, with clearing between them.
 *
 * Recording, not calculating (§2.4): the amounts are the bureau's, read off
 * the pay period the payroll journal already booked, so the payable clears
 * to exactly zero. A payment that did not match what was booked would leave a
 * residue on a payroll liability that nobody could explain.
 */
export function payrollPaymentEntry(doc: PayrollPaymentDocument): ProposedEntry {
  const allowed = PAYROLL_LIABILITY_ROLES[doc.liability];
  for (const o of doc.owed) {
    if (!allowed.includes(o.role)) {
      throw new UnbalancedRuleError('payroll_payment', `a ${doc.liability} payment cannot clear ${o.role}`);
    }
    if (o.amountMinor < 0n) throw new UnbalancedRuleError('payroll_payment', `a negative amount owed on ${o.role}`);
  }
  const total = doc.owed.reduce((a, o) => a + o.amountMinor, 0n);
  if (total <= 0n) {
    throw new UnbalancedRuleError('payroll_payment', `the pay period owes nothing for ${doc.liability}`);
  }
  const lines: ProposedLine[] = doc.owed.map((o) =>
    dr(o.role, o.locationId, o.amountMinor,
      o.employeeId === undefined ? {} : { counterpartyKind: 'employee', counterpartyId: o.employeeId }),
  );
  lines.push(cr(PAID_FROM[doc.paidFrom], doc.payingLocationId, total));
  const kept = withClearing(live(lines), doc.payingLocationId);
  assertBalances('payroll_payment', kept);
  return { sourceKind: 'payroll_payment', sourceId: doc.paymentId, documentDate: doc.paidOn, lines: kept };
}

// ---------------------------------------------------------------------------
// Sales tax settled with the authority
// ---------------------------------------------------------------------------

export interface TaxSettlementPart {
  readonly locationId: string;
  /** OUTPUT_TAX cleared here — credit balance, positive. */
  readonly outputMinor: bigint;
  /** INPUT_TAX cleared here — debit balance, positive. */
  readonly inputMinor: bigint;
}

export interface TaxSettlementDocument {
  readonly settlementId: string;
  readonly paidOn: string;
  readonly payingLocationId: string;
  readonly paidFrom: PaidFrom;
  readonly parts: readonly TaxSettlementPart[];
  /** What was filed and paid. */
  readonly paidMinor: bigint;
}

/**
 *   Dr OUTPUT_TAX               what each location collected, cleared
 *   Cr INPUT_TAX                what each location may reclaim, cleared
 *   Cr BANK | MOMO | TILL       what was paid
 *   Dr / Cr TAX_SETTLEMENT_DIFFERENCE   paid − proposed, when the return differed
 *
 * The proposal is the ledger's own net; a person supplies the date, the
 * reference and — only when the filed return differed — the amount. A
 * difference is booked openly rather than left on the tax accounts, where it
 * would surface next period as an unexplained balance. NEEDS AN ACCOUNTANT
 * (§2.8): a large difference usually means a posting is wrong, and the right
 * fix is that posting, not this line.
 */
export function taxSettlementEntry(doc: TaxSettlementDocument): ProposedEntry {
  if (doc.paidMinor < 0n) throw new UnbalancedRuleError('tax_settlement', 'a negative payment');
  const proposed = doc.parts.reduce((a, p) => a + p.outputMinor - p.inputMinor, 0n);
  if (proposed <= 0n) {
    throw new UnbalancedRuleError(
      'tax_settlement',
      `the net is ${proposed}: input tax covers output tax, so there is nothing to pay — carry it forward`,
    );
  }
  const lines: ProposedLine[] = [];
  for (const p of [...doc.parts].sort((a, b) => a.locationId.localeCompare(b.locationId))) {
    lines.push(signed('OUTPUT_TAX', p.locationId, p.outputMinor));
    lines.push(signed('INPUT_TAX', p.locationId, -p.inputMinor));
  }
  const at = doc.payingLocationId;
  lines.push(cr(PAID_FROM[doc.paidFrom], at, doc.paidMinor));
  lines.push(signed('TAX_SETTLEMENT_DIFFERENCE', at, doc.paidMinor - proposed, { memo: 'filed amount differs from the ledger' }));
  const kept = withClearing(live(lines), at);
  assertBalances('tax_settlement', kept);
  return { sourceKind: 'tax_settlement', sourceId: doc.settlementId, documentDate: doc.paidOn, lines: kept };
}

// ---------------------------------------------------------------------------
// The credit-loss allowance, brought to what the rates require
// ---------------------------------------------------------------------------

export interface CreditLossAllowanceDocument {
  readonly runId: string;
  readonly asAt: string;
  /** The tenant's root location: ageing is per customer, and customers are tenant-wide. */
  readonly locationId: string;
  /** required − previous. Positive raises the allowance; negative releases it. */
  readonly deltaMinor: bigint;
}

/**
 * `Dr BAD_DEBT_EXPENSE / Cr CREDIT_LOSS_ALLOWANCE` for an increase, the
 * reverse for a release. Only the MOVEMENT posts, so the allowance account
 * always holds exactly what the latest run required.
 *
 * At the root location: a customer account has no location (credit.ts), so
 * neither does its ageing. NEEDS AN ACCOUNTANT (§2.8): whether an allowance
 * per outlet is wanted, and whether write-offs should now be charged against
 * the allowance rather than to expense.
 */
export function creditLossAllowanceEntry(doc: CreditLossAllowanceDocument): ProposedEntry {
  if (doc.deltaMinor === 0n) {
    throw new UnbalancedRuleError('credit_loss_allowance', 'the allowance already stands at what the rates require');
  }
  const at = doc.locationId;
  const lines = doc.deltaMinor > 0n
    ? [dr('BAD_DEBT_EXPENSE', at, doc.deltaMinor), cr('CREDIT_LOSS_ALLOWANCE', at, doc.deltaMinor)]
    : [dr('CREDIT_LOSS_ALLOWANCE', at, -doc.deltaMinor), cr('BAD_DEBT_EXPENSE', at, -doc.deltaMinor)];
  assertBalances('credit_loss_allowance', lines);
  return { sourceKind: 'credit_loss_allowance', sourceId: doc.runId, documentDate: doc.asAt, lines };
}

/**
 * Σ (outstanding in band × rate), each band rounded ONCE half-up — ADR-0004's
 * explicit rounding, at the only boundary where a rate meets money.
 */
export function requiredAllowance(bandTotals: readonly bigint[], ratesBp: readonly number[]): bigint {
  if (bandTotals.length !== ratesBp.length) {
    throw new RangeError(`${bandTotals.length} bands but ${ratesBp.length} rates`);
  }
  let total = 0n;
  bandTotals.forEach((amount, i) => {
    if (amount <= 0n) return;
    const num = amount * BigInt(ratesBp[i]!);
    total += (num + 5000n) / 10000n;
  });
  return total;
}

// ---------------------------------------------------------------------------
// A supplier's invoice, matched to its goods receipts
// ---------------------------------------------------------------------------

export interface InvoicedReceipt {
  readonly receiptId: string;
  readonly locationId: string;
  /** What the receipt credited to GRNI: its net plus the tax it captured. */
  readonly grniMinor: bigint;
  /** The input-deductible tax the receipt already debited to INPUT_TAX. */
  readonly deductibleTaxMinor: bigint;
}

export interface SupplierInvoiceDocument {
  readonly invoiceId: string;
  readonly invoiceDate: string;
  readonly locationId: string;
  readonly supplierId: string;
  readonly totalMinor: bigint;
  readonly receipts: readonly InvoicedReceipt[];
  readonly taxes: readonly GoodsReceiptTax[];
}

/**
 *   Dr GRNI         each receipt, where it was received
 *   Dr / Cr INPUT_TAX   the invoice's deductible tax less what the receipts claimed
 *   Cr AP_TRADE     the invoice total, owed to the supplier
 *   Dr / Cr PPV     whatever is left: the invoice priced the goods differently
 *
 * Goods received not invoiced CLEARS here, which is the whole point of it: a
 * GRNI balance that never clears is a liability nobody can name. Input tax is
 * claimed on the invoice for whatever the receipts did not already claim —
 * nothing when capture was on and the receipt matched, all of it when capture
 * was off.
 *
 * The residual goes to price variance, which is right while the goods are
 * still on the shelf and approximately right once they are sold. NEEDS AN
 * ACCOUNTANT (§2.8): a large residual on goods already sold belongs in cost of
 * sales.
 */
export function supplierInvoiceEntry(doc: SupplierInvoiceDocument): ProposedEntry {
  if (doc.totalMinor <= 0n) throw new UnbalancedRuleError('supplier_invoice', 'an invoice total must be positive');
  if (doc.receipts.length === 0) {
    throw new UnbalancedRuleError('supplier_invoice', 'an invoice matched to no goods receipt has nothing to clear');
  }
  const supplier = { counterpartyKind: 'supplier' as const, counterpartyId: doc.supplierId };
  const at = doc.locationId;
  const lines: ProposedLine[] = [];
  let grni = 0n;
  let claimed = 0n;
  for (const r of [...doc.receipts].sort((a, b) => a.receiptId.localeCompare(b.receiptId))) {
    if (r.grniMinor < 0n) throw new UnbalancedRuleError('supplier_invoice', `receipt ${r.receiptId} has a negative value`);
    lines.push(dr('GRNI', r.locationId, r.grniMinor, { ...supplier, memo: `receipt ${r.receiptId}` }));
    grni += r.grniMinor;
    claimed += r.deductibleTaxMinor;
  }
  const deductible = doc.taxes.filter((t) => t.inputDeductible).reduce((a, t) => a + t.taxMinor, 0n);
  const extraTax = deductible - claimed;
  lines.push(signed('INPUT_TAX', at, extraTax, { memo: 'claimed on the supplier invoice' }));
  lines.push(cr('AP_TRADE', at, doc.totalMinor, supplier));
  lines.push(signed('PPV', at, doc.totalMinor - grni - extraTax, { memo: 'invoice differs from the receipts' }));
  const kept = withClearing(live(lines), at);
  assertBalances('supplier_invoice', kept);
  return { sourceKind: 'supplier_invoice', sourceId: doc.invoiceId, documentDate: doc.invoiceDate, lines: kept };
}

// ---------------------------------------------------------------------------
// Landed costs — freight, duty, clearing added to what stock cost
// ---------------------------------------------------------------------------

/** One receipt line, and the value the split is weighted by. */
export interface LandedCostTarget {
  readonly lineId: string;
  readonly productCategoryId?: string | undefined;
  readonly stocked: boolean;
  /** `line_net_minor` — the split is BY VALUE (0041). */
  readonly netMinor: bigint;
}

/**
 * Split a landed cost over a receipt's lines by invoiced value, largest
 * remainder, so the parts sum to the cost exactly and no pesewa is invented
 * or lost. A receipt whose lines all carry no value puts it all on the first.
 */
export function allocateLandedCost(amountMinor: bigint, targets: readonly LandedCostTarget[]): bigint[] {
  if (targets.length === 0) throw new RangeError('a landed cost needs a receipt line to land on');
  if (amountMinor <= 0n) throw new RangeError('a landed cost must be positive');
  return share(amountMinor, targets.map((t) => (t.netMinor > 0n ? t.netMinor : 0n)));
}

export interface LandedCostDocument {
  readonly landedCostId: string;
  readonly incurredOn: string;
  /** The receipt's location: the goods are there. */
  readonly locationId: string;
  readonly kind: 'FREIGHT' | 'DUTY' | 'CLEARING' | 'OTHER';
  readonly parts: readonly { readonly target: LandedCostTarget; readonly amountMinor: bigint }[];
}

/**
 * `Dr INVENTORY` (per product category; an expense for a non-stocked line) /
 * `Cr ACCRUED_LANDED_COSTS`.
 *
 * What it cost to get goods onto the shelf is part of what they cost
 * (IFRS for SMEs 13.5), so it is capitalised, and the same allocation feeds
 * the weighted-average cost the sale sweep relieves stock at. The credit is
 * an accrual: the haulier or the agent is paid later, and paying them is a
 * supplier payment (not yet built). NEEDS AN ACCOUNTANT (§2.8): a landed cost
 * recorded after the goods have sold is still capitalised here.
 */
export function landedCostEntry(doc: LandedCostDocument): ProposedEntry {
  const total = doc.parts.reduce((a, p) => a + p.amountMinor, 0n);
  if (total <= 0n) throw new UnbalancedRuleError('landed_cost', 'a landed cost of nothing has nothing to post');
  const buckets = new Map<string, { stocked: boolean; category: string; amount: bigint }>();
  for (const p of doc.parts) {
    if (p.amountMinor < 0n) throw new UnbalancedRuleError('landed_cost', 'a negative allocation');
    const category = p.target.productCategoryId ?? '';
    const k = `${p.target.stocked ? 'S' : 'N'}|${category}`;
    const b = buckets.get(k) ?? { stocked: p.target.stocked, category, amount: 0n };
    b.amount += p.amountMinor;
    buckets.set(k, b);
  }
  const at = doc.locationId;
  const memo = doc.kind.toLowerCase();
  const lines: ProposedLine[] = [];
  for (const k of [...buckets.keys()].sort()) {
    const b = buckets.get(k)!;
    const scope = b.category === '' ? {} : { productCategoryId: b.category };
    lines.push(dr(b.stocked ? 'INVENTORY' : 'OPERATING_EXPENSE', at, b.amount, { ...scope, memo }));
  }
  lines.push(cr('ACCRUED_LANDED_COSTS', at, total, { memo }));
  const kept = live(lines);
  assertBalances('landed_cost', kept);
  return { sourceKind: 'landed_cost', sourceId: doc.landedCostId, documentDate: doc.incurredOn, lines: kept };
}

// ---------------------------------------------------------------------------
// The opening position
// ---------------------------------------------------------------------------

export interface OpeningBalanceDocument {
  readonly openingId: string;
  readonly asAt: string;
  /** Equity is the tenant's, booked at the root; other locations clear to it. */
  readonly rootLocationId: string;
  /** DERIVED from the opening stock count at its own costs, never typed. */
  readonly stock: readonly { readonly locationId: string; readonly productCategoryId?: string | undefined; readonly valueMinor: bigint }[];
  /** DERIVED from each cash account's stated opening balance; signed, debit positive. */
  readonly cash: readonly { readonly locationId: string; readonly accountId: string; readonly balanceMinor: bigint }[];
  /** Typed: assets bought before launch, a loan, anything else on a named account. */
  readonly typed: readonly {
    readonly locationId: string; readonly accountId: string;
    readonly debitMinor: bigint; readonly creditMinor: bigint; readonly memo?: string | undefined;
  }[];
  readonly statedCapitalMinor: bigint;
  /** Signed, natural direction: positive is accumulated profit (a credit). */
  readonly retainedEarningsMinor: bigint;
  /**
   * What each customer owed on the day (0043), where the debt sits. The same
   * figures open the credit ledger as CHARGE entries, so the receivables
   * control and the customer sub-ledger agree from the first day.
   */
  readonly receivables?: readonly { readonly locationId: string; readonly customerId: string; readonly amountMinor: bigint }[];
  /** What was owed to each supplier (0043), opened as unpaid supplier invoices. */
  readonly payables?: readonly { readonly locationId: string; readonly supplierId: string; readonly amountMinor: bigint }[];
}

/**
 * Debits less credits before equity, i.e. the net assets the opening
 * position holds, and the retained earnings that would make it balance.
 * The form shows this; it never fills it in.
 */
export function openingPosition(doc: Omit<OpeningBalanceDocument, 'retainedEarningsMinor'>): {
  netAssetsMinor: bigint; impliedRetainedEarningsMinor: bigint;
} {
  let net = 0n;
  for (const s of doc.stock) net += s.valueMinor;
  for (const c of doc.cash) net += c.balanceMinor;
  for (const t of doc.typed) net += t.debitMinor - t.creditMinor;
  for (const r of doc.receivables ?? []) net += r.amountMinor;
  for (const p of doc.payables ?? []) net -= p.amountMinor;
  return { netAssetsMinor: net, impliedRetainedEarningsMinor: net - doc.statedCapitalMinor };
}

/**
 *   Dr INVENTORY      opening stock at its counted cost, per location and category
 *   Dr / Cr <account> each cash account's opening balance, and each typed line
 *   Dr AR_TRADE       what each customer owed, to that customer (0043)
 *   Cr AP_TRADE       what was owed to each supplier, to that supplier (0043)
 *   Cr STATED_CAPITAL what the owners put in
 *   Cr / Dr RETAINED_EARNINGS  what the person stated
 *
 * RETAINED EARNINGS MUST AGREE AND IS NEVER FORCED. If the assets, less the
 * liabilities, less the capital, is not the retained earnings the person
 * typed, the rule refuses and says by how much: a plug would hide a missing
 * loan or a mis-typed asset inside equity, where nobody looks. Receivables and
 * payables are per customer and per supplier, never a typed control-account
 * figure: a control balance with no names behind it could never be collected,
 * paid or aged. (Tenant #1 opens both at zero — open-questions Q21 — but a
 * business moving over from another system does not.)
 */
export function openingBalanceEntry(doc: OpeningBalanceDocument): ProposedEntry {
  if (doc.statedCapitalMinor < 0n) throw new UnbalancedRuleError('opening_balance', 'negative stated capital');
  const { impliedRetainedEarningsMinor } = openingPosition(doc);
  if (impliedRetainedEarningsMinor !== doc.retainedEarningsMinor) {
    throw new UnbalancedRuleError(
      'opening_balance',
      `the opening position does not balance: retained earnings of ${doc.retainedEarningsMinor} were stated, ` +
        `but the assets less liabilities less stated capital come to ${impliedRetainedEarningsMinor} ` +
        `(a difference of ${impliedRetainedEarningsMinor - doc.retainedEarningsMinor})`,
    );
  }
  const lines: ProposedLine[] = [];
  for (const s of doc.stock) {
    if (s.valueMinor < 0n) throw new UnbalancedRuleError('opening_balance', 'negative opening stock');
    lines.push(dr('INVENTORY', s.locationId, s.valueMinor,
      { ...(s.productCategoryId === undefined ? {} : { productCategoryId: s.productCategoryId }), memo: 'opening stock' }));
  }
  for (const c of doc.cash) {
    lines.push(signed('ACCOUNT', c.locationId, c.balanceMinor, { accountId: c.accountId, memo: 'opening balance' }));
  }
  for (const t of doc.typed) {
    if ((t.debitMinor === 0n) === (t.creditMinor === 0n) || t.debitMinor < 0n || t.creditMinor < 0n) {
      throw new UnbalancedRuleError('opening_balance', 'a typed line must carry exactly one positive side');
    }
    lines.push({
      role: 'ACCOUNT', locationId: t.locationId, debitMinor: t.debitMinor, creditMinor: t.creditMinor,
      accountId: t.accountId, ...(t.memo === undefined ? {} : { memo: t.memo }),
    });
  }
  for (const r of doc.receivables ?? []) {
    if (r.amountMinor <= 0n) throw new UnbalancedRuleError('opening_balance', 'an opening receivable must be positive');
    lines.push(dr('AR_TRADE', r.locationId, r.amountMinor,
      { counterpartyKind: 'customer', counterpartyId: r.customerId, memo: 'opening balance' }));
  }
  for (const p of doc.payables ?? []) {
    if (p.amountMinor <= 0n) throw new UnbalancedRuleError('opening_balance', 'an opening payable must be positive');
    lines.push(cr('AP_TRADE', p.locationId, p.amountMinor,
      { counterpartyKind: 'supplier', counterpartyId: p.supplierId, memo: 'opening balance' }));
  }
  const root = doc.rootLocationId;
  lines.push(cr('STATED_CAPITAL', root, doc.statedCapitalMinor));
  lines.push(signed('RETAINED_EARNINGS', root, -doc.retainedEarningsMinor, { memo: 'opening retained earnings' }));
  const kept = withClearing(live(lines), root);
  assertBalances('opening_balance', kept);
  return { sourceKind: 'opening_balance', sourceId: doc.openingId, documentDate: doc.asAt, lines: kept };
}


// ===========================================================================
// GROUP C (0042) — the inputs nothing else can derive
// ===========================================================================

// ---------------------------------------------------------------------------
// Supplier payments
// ---------------------------------------------------------------------------

export interface SupplierPaymentAllocation {
  readonly kind: 'INVOICE' | 'LANDED_COST';
  /** Where the obligation was raised: it is cleared there. */
  readonly locationId: string;
  readonly amountMinor: bigint;
  /** The invoice's supplier — the AP sub-ledger's counterparty. */
  readonly supplierId?: string | undefined;
}

export interface SupplierPaymentDocument {
  readonly paymentId: string;
  readonly paidOn: string;
  readonly payingLocationId: string;
  readonly paidFrom: PaidFrom;
  readonly amountMinor: bigint;
  readonly allocations: readonly SupplierPaymentAllocation[];
}

/**
 *   Dr AP_TRADE               each invoice paid, where it was raised, to the supplier
 *   Dr ACCRUED_LANDED_COSTS   each landed cost paid, where the goods arrived
 *   Cr BANK | MOMO | TILL     the money, where it left
 *
 * A payment is ALWAYS fully allocated: money paid to a supplier with no bill
 * to set it against is an advance, which this system does not hold yet, and
 * guessing where it belongs would put a debit balance in payables nobody can
 * explain.
 */
export function supplierPaymentEntry(doc: SupplierPaymentDocument): ProposedEntry {
  if (doc.amountMinor <= 0n) throw new UnbalancedRuleError('supplier_payment', 'a payment must be positive');
  const allocated = doc.allocations.reduce((a, x) => a + x.amountMinor, 0n);
  if (allocated !== doc.amountMinor) {
    throw new UnbalancedRuleError('supplier_payment', `the payment is ${doc.amountMinor} but ${allocated} is allocated`);
  }
  const lines: ProposedLine[] = [];
  for (const a of doc.allocations) {
    if (a.amountMinor <= 0n) throw new UnbalancedRuleError('supplier_payment', 'an allocation must be positive');
    if (a.kind === 'INVOICE') {
      if (a.supplierId === undefined) throw new UnbalancedRuleError('supplier_payment', 'an invoice allocation needs its supplier');
      lines.push(dr('AP_TRADE', a.locationId, a.amountMinor, { counterpartyKind: 'supplier', counterpartyId: a.supplierId }));
    } else {
      lines.push(dr('ACCRUED_LANDED_COSTS', a.locationId, a.amountMinor, { memo: 'landed cost paid' }));
    }
  }
  lines.push(cr(PAID_FROM[doc.paidFrom], doc.payingLocationId, doc.amountMinor));
  const kept = withClearing(live(lines), doc.payingLocationId);
  assertBalances('supplier_payment', kept);
  return { sourceKind: 'supplier_payment', sourceId: doc.paymentId, documentDate: doc.paidOn, lines: kept };
}

// ---------------------------------------------------------------------------
// Purchase returns — the debit note for goods sent back
// ---------------------------------------------------------------------------

export interface PurchaseReturnDocument {
  readonly returnId: string;
  readonly returnDate: string;
  /** The yard the goods left; the invoice credited may have been raised elsewhere. */
  readonly locationId: string;
  readonly invoiceLocationId: string;
  readonly supplierId: string;
  /** What the supplier credits, tax included. */
  readonly totalMinor: bigint;
  readonly taxes: readonly GoodsReceiptTax[];
  /**
   * The returned stock at weighted-average cost, when the costing method is
   * confirmed. Null before: the stock then leaves at the note's own net value.
   */
  readonly inventoryCostMinor: bigint | null;
}

/**
 *   Dr AP_TRADE      the credit, against the supplier, where the invoice was raised
 *   Cr INPUT_TAX     the recoverable tax on the note
 *   Cr INVENTORY     the stock that left, at its cost
 *   Dr / Cr PPV      any difference between the credit and that cost
 *
 * The yard already moved the stock (a RETURN_TO_SUPPLIER movement); this is
 * the money side of it, so inventory in the ledger follows the stock ledger.
 * Non-recoverable tax was capitalised into the goods, so it leaves with them.
 */
export function purchaseReturnEntry(doc: PurchaseReturnDocument): ProposedEntry {
  if (doc.totalMinor <= 0n) throw new UnbalancedRuleError('purchase_return', 'a debit note must be positive');
  const deductible = doc.taxes.filter((t) => t.inputDeductible).reduce((a, t) => a + t.taxMinor, 0n);
  if (deductible > doc.totalMinor) throw new UnbalancedRuleError('purchase_return', 'the tax exceeds the note');
  const net = doc.totalMinor - deductible;
  const stock = doc.inventoryCostMinor ?? net;
  if (stock < 0n) throw new UnbalancedRuleError('purchase_return', 'a negative stock cost');
  const at = doc.locationId;
  const lines: ProposedLine[] = [
    dr('AP_TRADE', doc.invoiceLocationId, doc.totalMinor, { counterpartyKind: 'supplier', counterpartyId: doc.supplierId }),
    cr('INPUT_TAX', at, deductible, { memo: 'reversed on the debit note' }),
    cr('INVENTORY', at, stock, { memo: 'returned to supplier' }),
    signed('PPV', at, stock - net, { memo: 'credit differs from the stock cost' }),
  ];
  const kept = withClearing(live(lines), at);
  assertBalances('purchase_return', kept);
  return { sourceKind: 'purchase_return', sourceId: doc.returnId, documentDate: doc.returnDate, lines: kept };
}

// ---------------------------------------------------------------------------
// Fixed assets
// ---------------------------------------------------------------------------

function monthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

/** The last day of `date`'s month, as YYYY-MM-DD. */
export function monthEnd(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${date.slice(0, 7)}-${String(last).padStart(2, '0')}`;
}

export interface DepreciableAsset {
  readonly costMinor: bigint;
  readonly residualMinor: bigint;
  readonly usefulLifeMonths: number;
  /** Depreciation starts the month AFTER this date's month. */
  readonly availableOn: string;
}

/** Whole months of depreciation an asset has earned by the end of `throughDate`'s month. */
export function monthsDepreciated(asset: DepreciableAsset, throughDate: string): number {
  const m = monthIndex(throughDate) - monthIndex(asset.availableOn);
  return Math.max(0, Math.min(m, asset.usefulLifeMonths));
}

/**
 * Straight line, CUMULATIVE: (cost − residual) × months ÷ life, rounded half
 * up. Charging the difference between two cumulative figures means rounding
 * never accumulates — the last month lands the asset on its residual exactly.
 */
export function depreciationToDate(asset: DepreciableAsset, throughDate: string): bigint {
  if (asset.residualMinor < 0n || asset.residualMinor >= asset.costMinor) {
    throw new RangeError('residual value must be at least zero and below cost');
  }
  if (!Number.isInteger(asset.usefulLifeMonths) || asset.usefulLifeMonths < 1) {
    throw new RangeError('useful life must be a whole number of months');
  }
  const months = monthsDepreciated(asset, throughDate);
  return divRound((asset.costMinor - asset.residualMinor) * BigInt(months), BigInt(asset.usefulLifeMonths), 'half-up');
}

export interface FixedAssetAcquisitionDocument {
  readonly assetId: string;
  readonly acquiredOn: string;
  readonly locationId: string;
  readonly costAccountId: string;
  readonly costMinor: bigint;
  readonly paidFrom: PaidFrom;
  readonly payingLocationId: string;
}

/** `Dr <class cost account>` where the asset is / `Cr BANK | MOMO | TILL` where the money left. */
export function fixedAssetAcquisitionEntry(doc: FixedAssetAcquisitionDocument): ProposedEntry {
  if (doc.costMinor <= 0n) throw new UnbalancedRuleError('fixed_asset', 'an asset must cost something');
  const lines = [
    dr('ACCOUNT', doc.locationId, doc.costMinor, { accountId: doc.costAccountId, memo: 'asset acquired' }),
    cr(PAID_FROM[doc.paidFrom], doc.payingLocationId, doc.costMinor),
  ];
  const kept = withClearing(live(lines), doc.payingLocationId);
  assertBalances('fixed_asset', kept);
  return { sourceKind: 'fixed_asset', sourceId: doc.assetId, documentDate: doc.acquiredOn, lines: kept };
}

export interface DepreciationCharge {
  readonly assetId: string;
  readonly locationId: string;
  readonly expenseAccountId: string;
  readonly accumulatedAccountId: string;
  readonly amountMinor: bigint;
}

export interface DepreciationRunDocument {
  readonly runId: string;
  readonly throughDate: string;
  readonly charges: readonly DepreciationCharge[];
}

/** Per asset: `Dr <class expense account>` / `Cr <class accumulated depreciation>`, where the asset is. */
export function depreciationRunEntry(doc: DepreciationRunDocument): ProposedEntry {
  const lines: ProposedLine[] = [];
  for (const c of doc.charges) {
    if (c.amountMinor <= 0n) throw new UnbalancedRuleError('depreciation_run', `asset ${c.assetId} has a non-positive charge`);
    lines.push(dr('ACCOUNT', c.locationId, c.amountMinor, { accountId: c.expenseAccountId, memo: `depreciation ${c.assetId}` }));
    lines.push(cr('ACCOUNT', c.locationId, c.amountMinor, { accountId: c.accumulatedAccountId, memo: `depreciation ${c.assetId}` }));
  }
  if (lines.length === 0) throw new UnbalancedRuleError('depreciation_run', 'nothing to depreciate');
  assertBalances('depreciation_run', lines);
  return { sourceKind: 'depreciation_run', sourceId: doc.runId, documentDate: doc.throughDate, lines };
}

export interface FixedAssetDisposalDocument {
  readonly disposalId: string;
  readonly disposedOn: string;
  readonly locationId: string;
  readonly costAccountId: string;
  readonly accumulatedAccountId: string;
  readonly costMinor: bigint;
  /** What the depreciation runs charged — the asset's own history, never re-derived. */
  readonly accumulatedMinor: bigint;
  readonly proceedsMinor: bigint;
  readonly receivedInto: PaidFrom | null;
  readonly receivingLocationId: string;
}

/**
 *   Dr <accumulated depreciation>  what was charged
 *   Dr BANK | MOMO | TILL          the proceeds
 *   Cr <cost account>              the cost, off the register
 *   Cr / Dr ASSET_DISPOSAL_GAIN_LOSS  proceeds less carrying amount
 */
export function fixedAssetDisposalEntry(doc: FixedAssetDisposalDocument): ProposedEntry {
  if (doc.accumulatedMinor < 0n || doc.accumulatedMinor > doc.costMinor) {
    throw new UnbalancedRuleError('fixed_asset_disposal', 'accumulated depreciation outside 0..cost');
  }
  if (doc.proceedsMinor < 0n) throw new UnbalancedRuleError('fixed_asset_disposal', 'negative proceeds');
  if ((doc.proceedsMinor === 0n) !== (doc.receivedInto === null)) {
    throw new UnbalancedRuleError('fixed_asset_disposal', 'proceeds and where they were received go together');
  }
  const at = doc.locationId;
  const lines: ProposedLine[] = [
    dr('ACCOUNT', at, doc.accumulatedMinor, { accountId: doc.accumulatedAccountId, memo: 'disposal' }),
    cr('ACCOUNT', at, doc.costMinor, { accountId: doc.costAccountId, memo: 'disposal' }),
    // Gain is a credit: proceeds + accumulated − cost.
    signed('ASSET_DISPOSAL_GAIN_LOSS', at, doc.costMinor - doc.accumulatedMinor - doc.proceedsMinor, { memo: 'disposal' }),
  ];
  if (doc.receivedInto !== null) lines.push(dr(PAID_FROM[doc.receivedInto], doc.receivingLocationId, doc.proceedsMinor));
  const kept = withClearing(live(lines), at);
  assertBalances('fixed_asset_disposal', kept);
  return { sourceKind: 'fixed_asset_disposal', sourceId: doc.disposalId, documentDate: doc.disposedOn, lines: kept };
}

// ---------------------------------------------------------------------------
// Loans
// ---------------------------------------------------------------------------

export interface LoanReceiptDocument {
  readonly loanId: string;
  readonly receivedOn: string;
  readonly locationId: string;
  readonly receivedInto: PaidFrom;
  readonly principalMinor: bigint;
}

/** `Dr BANK | MOMO | TILL` / `Cr LOAN_PAYABLE`. A loan on the opening position posts nothing here. */
export function loanReceiptEntry(doc: LoanReceiptDocument): ProposedEntry {
  if (doc.principalMinor <= 0n) throw new UnbalancedRuleError('loan', 'a loan must be positive');
  const lines = [
    dr(PAID_FROM[doc.receivedInto], doc.locationId, doc.principalMinor),
    cr('LOAN_PAYABLE', doc.locationId, doc.principalMinor, { memo: `loan ${doc.loanId}` }),
  ];
  assertBalances('loan', lines);
  return { sourceKind: 'loan', sourceId: doc.loanId, documentDate: doc.receivedOn, lines };
}

export interface LoanRepaymentDocument {
  readonly repaymentId: string;
  readonly loanId: string;
  readonly paidOn: string;
  readonly locationId: string;
  readonly paidFrom: PaidFrom;
  /** Both from the lender's statement — split, never derived from a rate. */
  readonly principalMinor: bigint;
  readonly interestMinor: bigint;
}

/** `Dr LOAN_PAYABLE` principal, `Dr INTEREST_EXPENSE` interest / `Cr BANK | MOMO | TILL` the total. */
export function loanRepaymentEntry(doc: LoanRepaymentDocument): ProposedEntry {
  if (doc.principalMinor < 0n || doc.interestMinor < 0n) throw new UnbalancedRuleError('loan_repayment', 'negative split');
  const total = doc.principalMinor + doc.interestMinor;
  if (total <= 0n) throw new UnbalancedRuleError('loan_repayment', 'a repayment of nothing');
  const at = doc.locationId;
  const lines = live([
    dr('LOAN_PAYABLE', at, doc.principalMinor, { memo: `loan ${doc.loanId}` }),
    dr('INTEREST_EXPENSE', at, doc.interestMinor, { memo: `loan ${doc.loanId}` }),
    cr(PAID_FROM[doc.paidFrom], at, total),
  ]);
  assertBalances('loan_repayment', lines);
  return { sourceKind: 'loan_repayment', sourceId: doc.repaymentId, documentDate: doc.paidOn, lines };
}

/**
 * The part of a loan's principal due within twelve months of `asAt`: the
 * schedule's principal falling due by then, less what has been repaid, kept
 * within what is outstanding. Repayments are taken against the earliest
 * instalments first, so an early repayment shortens the current portion.
 */
export function loanCurrentPortion(
  schedule: readonly { readonly dueOn: string; readonly principalMinor: bigint }[],
  repaidMinor: bigint,
  outstandingMinor: bigint,
  asAt: string,
): bigint {
  const horizon = `${String(Number(asAt.slice(0, 4)) + 1)}${asAt.slice(4)}`;
  const due = schedule.filter((s) => s.dueOn <= horizon).reduce((a, s) => a + s.principalMinor, 0n);
  const current = due - repaidMinor;
  if (current <= 0n) return 0n;
  return current > outstandingMinor ? (outstandingMinor > 0n ? outstandingMinor : 0n) : current;
}

// ---------------------------------------------------------------------------
// Equity
// ---------------------------------------------------------------------------

export type EquityEventKind = 'CAPITAL_INTRODUCED' | 'DIVIDEND_DECLARED' | 'DIVIDEND_PAID';

export interface EquityEventDocument {
  readonly eventId: string;
  readonly kind: EquityEventKind;
  readonly occurredOn: string;
  readonly locationId: string;
  readonly amountMinor: bigint;
  readonly paidFrom: PaidFrom | null;
}

/**
 *   CAPITAL_INTRODUCED  Dr BANK | MOMO | TILL   / Cr STATED_CAPITAL
 *   DIVIDEND_DECLARED   Dr RETAINED_EARNINGS     / Cr DIVIDENDS_PAYABLE
 *   DIVIDEND_PAID       Dr DIVIDENDS_PAYABLE     / Cr BANK | MOMO | TILL
 */
export function equityEventEntry(doc: EquityEventDocument): ProposedEntry {
  if (doc.amountMinor <= 0n) throw new UnbalancedRuleError('equity_event', 'an amount must be positive');
  if ((doc.kind === 'DIVIDEND_DECLARED') !== (doc.paidFrom === null)) {
    throw new UnbalancedRuleError('equity_event', 'a declaration moves no money; capital and dividend payments do');
  }
  const at = doc.locationId;
  const a = doc.amountMinor;
  const lines =
    doc.kind === 'CAPITAL_INTRODUCED'
      ? [dr(PAID_FROM[doc.paidFrom!], at, a), cr('STATED_CAPITAL', at, a)]
      : doc.kind === 'DIVIDEND_DECLARED'
        ? [dr('RETAINED_EARNINGS', at, a, { memo: 'dividend declared' }), cr('DIVIDENDS_PAYABLE', at, a)]
        : [dr('DIVIDENDS_PAYABLE', at, a), cr(PAID_FROM[doc.paidFrom!], at, a)];
  assertBalances('equity_event', lines);
  return { sourceKind: 'equity_event', sourceId: doc.eventId, documentDate: doc.occurredOn, lines };
}

// ---------------------------------------------------------------------------
// Manual journals
// ---------------------------------------------------------------------------

export interface ManualJournalDocument {
  readonly journalId: string;
  readonly journalDate: string;
  readonly lines: readonly {
    readonly accountId: string; readonly locationId: string;
    readonly debitMinor: bigint; readonly creditMinor: bigint; readonly memo?: string | undefined;
  }[];
}

/**
 * The lines as the person wrote them, against named accounts. They must
 * balance PER LOCATION — the same rule every entry keeps — so a journal that
 * moves something between outlets says so with its own clearing lines.
 */
export function manualJournalEntry(doc: ManualJournalDocument): ProposedEntry {
  const lines: ProposedLine[] = doc.lines.map((l) => {
    if ((l.debitMinor === 0n) === (l.creditMinor === 0n) || l.debitMinor < 0n || l.creditMinor < 0n) {
      throw new UnbalancedRuleError('manual_journal', 'each line carries exactly one positive side');
    }
    return {
      role: 'ACCOUNT', locationId: l.locationId, debitMinor: l.debitMinor, creditMinor: l.creditMinor,
      accountId: l.accountId, ...(l.memo === undefined ? {} : { memo: l.memo }),
    };
  });
  assertBalances('manual_journal', lines);
  return { sourceKind: 'manual_journal', sourceId: doc.journalId, documentDate: doc.journalDate, lines };
}

/** Per location, debits less credits. Every entry must come to zero at each. */
export function imbalanceByLocation(
  lines: readonly { readonly locationId: string; readonly debitMinor: bigint; readonly creditMinor: bigint }[],
): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const l of lines) out.set(l.locationId, (out.get(l.locationId) ?? 0n) + l.debitMinor - l.creditMinor);
  for (const [k, v] of [...out]) if (v === 0n) out.delete(k);
  return out;
}

// ---------------------------------------------------------------------------
// The accountant's figures
// ---------------------------------------------------------------------------

export interface InventoryWriteDownDocument {
  readonly writeDownId: string;
  readonly asAt: string;
  readonly locationId: string;
  /** Required less previously held. Positive: written down further. */
  readonly deltaMinor: bigint;
}

/** `Dr INVENTORY_WRITE_DOWN_EXPENSE` / `Cr INVENTORY_WRITE_DOWN` by the change; reversed when it falls. */
export function inventoryWriteDownEntry(doc: InventoryWriteDownDocument): ProposedEntry {
  if (doc.deltaMinor === 0n) throw new UnbalancedRuleError('inventory_write_down', 'no change to post');
  const lines = [
    signed('INVENTORY_WRITE_DOWN_EXPENSE', doc.locationId, doc.deltaMinor, { memo: 'net realisable value' }),
    signed('INVENTORY_WRITE_DOWN', doc.locationId, -doc.deltaMinor, { memo: 'net realisable value' }),
  ];
  assertBalances('inventory_write_down', lines);
  return { sourceKind: 'inventory_write_down', sourceId: doc.writeDownId, documentDate: doc.asAt, lines };
}

export interface IncomeTaxProvisionDocument {
  readonly provisionId: string;
  readonly asAt: string;
  readonly locationId: string;
  /** The accountant's charge to date less what was already provided. Never from a rate. */
  readonly deltaMinor: bigint;
}

/** `Dr TAX_EXPENSE` / `Cr TAX_PAYABLE` by the change in the accountant's figure. */
export function incomeTaxProvisionEntry(doc: IncomeTaxProvisionDocument): ProposedEntry {
  if (doc.deltaMinor === 0n) throw new UnbalancedRuleError('income_tax_provision', 'no change to post');
  const lines = [
    signed('TAX_EXPENSE', doc.locationId, doc.deltaMinor, { memo: "the accountant's tax charge" }),
    signed('TAX_PAYABLE', doc.locationId, -doc.deltaMinor, { memo: "the accountant's tax charge" }),
  ];
  assertBalances('income_tax_provision', lines);
  return { sourceKind: 'income_tax_provision', sourceId: doc.provisionId, documentDate: doc.asAt, lines };
}

export interface IncomeTaxPaymentDocument {
  readonly paymentId: string;
  readonly paidOn: string;
  readonly locationId: string;
  readonly paidFrom: PaidFrom;
  readonly amountMinor: bigint;
}

/** `Dr TAX_PAYABLE` / `Cr BANK | MOMO | TILL`. A payment ahead of the charge leaves a debit — a prepayment. */
export function incomeTaxPaymentEntry(doc: IncomeTaxPaymentDocument): ProposedEntry {
  if (doc.amountMinor <= 0n) throw new UnbalancedRuleError('income_tax_payment', 'a payment must be positive');
  const lines = [dr('TAX_PAYABLE', doc.locationId, doc.amountMinor), cr(PAID_FROM[doc.paidFrom], doc.locationId, doc.amountMinor)];
  assertBalances('income_tax_payment', lines);
  return { sourceKind: 'income_tax_payment', sourceId: doc.paymentId, documentDate: doc.paidOn, lines };
}
