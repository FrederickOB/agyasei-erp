/**
 * THE PRESENTED BALANCE SHEET — as at a date, balanced, and honest about how.
 *
 * `statements.ts` returns the ledger's raw balances per account, and its
 * balance sheet shows a gap mid-year (the unclosed profit). This module turns
 * the SAME lines into the statement a reader expects, using only what the
 * ledger already holds:
 *
 *  1. PROFIT FOR THE YEAR is derived: revenue less expenses dated from the
 *     start of the fiscal year containing the date, up to the date.
 *  2. RETAINED EARNINGS is the retained-earnings account PLUS every earlier
 *     year's result not yet closed into it.
 *     Year-end closing entries are ignored in both, so the sheet is correct
 *     whether or not a close has been run (none exists yet).
 *  3. RECLASSIFICATIONS, after the query, never by journal:
 *       · a customer whose receivable is a CREDIT balance has paid ahead —
 *         that is a liability (customer deposits), not a smaller asset;
 *       · output tax and recoverable input tax are presented NET, on
 *         whichever side the net falls;
 *       · a bank account with a credit balance is an overdraft, a liability.
 *
 * Totals are computed after reclassification. `balanced` is false and
 * `differenceMinor` names the gap when they disagree — the sheet is never
 * forced to balance.
 *
 * What identifies an account's part in this is data, never a code or a name:
 * its type, its control kind (AR, BANK) and the posting roles it is mapped to
 * (INPUT_TAX, OUTPUT_TAX, RETAINED_EARNINGS). A tenant's own chart works the
 * same way the draft does (CLAUDE.md §2.9).
 */
import type { Queryable } from '../testing/harness.js';
import { loansCurrentPortion } from './books.js';

/** The source kind a year-end closing entry will carry. Excluded from both sides. */
export const CLOSING_SOURCE_KIND = 'year_end_close';

export type BalanceSheetSection = 'ASSET' | 'LIABILITY' | 'EQUITY';

export interface AccountBalance {
  readonly accountId: string;
  readonly code: string;
  readonly name: string;
  readonly accountType: BalanceSheetSection;
  readonly controlKind: string | null;
  /** Σ debit − Σ credit as at the date, in scope. */
  readonly netDebitMinor: bigint;
  /** The account's `report_line_key`: a statement line's code groups it under that line (0041). */
  readonly reportLineKey?: string | undefined;
}

/** A platform statement line (`platform.statement_line`, 0041). */
export interface StatementLineDef {
  readonly code: string;
  readonly section: BalanceSheetSection;
  readonly label: string;
  readonly sortOrder: number;
}

/** One AR-control account's balance for one counterparty (null: lines with none). */
export interface CounterpartyBalance {
  readonly accountId: string;
  readonly counterpartyId: string | null;
  readonly netDebitMinor: bigint;
}

export interface PresentationInput {
  readonly accounts: readonly AccountBalance[];
  readonly receivablesByCounterparty: readonly CounterpartyBalance[];
  readonly taxAccountIds: ReadonlySet<string>;
  readonly retainedEarningsAccountIds: ReadonlySet<string>;
  /** Revenue − expenses dated before the fiscal year started. Profit positive. */
  readonly priorYearsResultMinor: bigint;
  /** Revenue − expenses from the fiscal year's start to the date. Profit positive. */
  readonly profitForYearMinor: bigint;
  /** When given, accounts whose report_line_key names one are grouped under it. */
  readonly statementLines?: readonly StatementLineDef[] | undefined;
  /** Accounts that hold borrowings (LOAN_PAYABLE). */
  readonly loanAccountIds?: ReadonlySet<string> | undefined;
  /**
   * The principal due within twelve months, from the loans' schedules (0042).
   * Moved out of the loan accounts' line into current borrowings.
   */
  readonly loanCurrentPortionMinor?: bigint | undefined;
}

export type PresentedLineKind =
  | 'account'
  | 'statement_line'
  | 'net_tax'
  | 'customer_deposits'
  | 'overdraft'
  | 'loan_current_portion'
  | 'retained_earnings'
  | 'profit_for_year';

export interface PresentedLine {
  readonly key: string;
  readonly label: string;
  readonly section: BalanceSheetSection;
  readonly kind: PresentedLineKind;
  /** In the section's natural direction: an asset or a liability positive. */
  readonly amountMinor: bigint;
  /** The accounts behind the line, for drill-down. Empty for a derived line. */
  readonly accountIds: readonly string[];
  /** The account code, when the line is one account. */
  readonly code: string | null;
}

export interface Reclassification {
  readonly kind: 'customer_deposits' | 'net_tax' | 'overdraft' | 'loan_current_portion';
  readonly amountMinor: bigint;
  readonly detail: string;
}

export interface PresentedBalanceSheet {
  readonly lines: readonly PresentedLine[];
  readonly reclassifications: readonly Reclassification[];
  readonly assetMinor: bigint;
  readonly liabilityMinor: bigint;
  readonly equityMinor: bigint;
  readonly equityAndLiabilitiesMinor: bigint;
  readonly balanced: boolean;
  /** Assets − (equity + liabilities). Zero when balanced; never forced to be. */
  readonly differenceMinor: bigint;
}

const SECTION_ORDER: Record<BalanceSheetSection, number> = { ASSET: 0, LIABILITY: 1, EQUITY: 2 };

/**
 * Pure: the ledger's balances in, the presented statement out. Every
 * reclassification moves an amount between lines and changes neither side's
 * difference — `presentation.test.ts` holds that as a property.
 */
export function presentBalanceSheet(input: PresentationInput): PresentedBalanceSheet {
  const lines: PresentedLine[] = [];
  const reclassifications: Reclassification[] = [];

  // ── 1. Customers in credit → deposits ────────────────────────────────────
  const byCustomer = new Map<string, bigint>();
  for (const b of input.receivablesByCounterparty) {
    if (b.counterpartyId === null) continue;
    byCustomer.set(b.counterpartyId, (byCustomer.get(b.counterpartyId) ?? 0n) + b.netDebitMinor);
  }
  const inCredit = new Set([...byCustomer].filter(([, net]) => net < 0n).map(([id]) => id));
  // Taking a customer in credit out of each receivable account RAISES that
  // account by what they were netting it down by.
  const receivableAddBack = new Map<string, bigint>();
  for (const b of input.receivablesByCounterparty) {
    if (b.counterpartyId === null || !inCredit.has(b.counterpartyId)) continue;
    receivableAddBack.set(b.accountId, (receivableAddBack.get(b.accountId) ?? 0n) - b.netDebitMinor);
  }
  let depositsMinor = 0n;
  for (const id of inCredit) depositsMinor -= byCustomer.get(id)!;

  // ── 2. Accounts, with tax set aside to net and overdrafts moved ──────────
  let taxRecoverableNet = 0n; // Σ net debit of ASSET tax accounts
  let taxPayableNet = 0n; // Σ net debit of LIABILITY tax accounts
  const taxIds: string[] = [];
  let retainedPlaced = false;
  const sorted = [...input.accounts].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  // The current portion is taken from the loan accounts in code order, never
  // more than an account holds — a schedule can say more is due than the
  // ledger shows owing, and the sheet must not invent a liability.
  let currentPortionLeft = input.loanCurrentPortionMinor ?? 0n;
  let currentPortionMoved = 0n;
  const currentPortionIds: string[] = [];

  for (const a of sorted) {
    if (input.taxAccountIds.has(a.accountId)) {
      if (a.accountType === 'ASSET') taxRecoverableNet += a.netDebitMinor;
      else taxPayableNet += a.netDebitMinor;
      taxIds.push(a.accountId);
      continue;
    }
    if (a.accountType === 'ASSET') {
      if (a.controlKind === 'BANK' && a.netDebitMinor < 0n) {
        lines.push({
          key: `overdraft:${a.accountId}`,
          label: `${a.name} — overdrawn`,
          section: 'LIABILITY',
          kind: 'overdraft',
          amountMinor: -a.netDebitMinor,
          accountIds: [a.accountId],
          code: a.code,
        });
        reclassifications.push({
          kind: 'overdraft',
          amountMinor: -a.netDebitMinor,
          detail: `${a.code} ${a.name} has a credit balance, so it is shown as an overdraft under liabilities rather than as negative cash.`,
        });
        continue;
      }
      lines.push(accountLine(a, a.netDebitMinor + (receivableAddBack.get(a.accountId) ?? 0n)));
      continue;
    }
    if (a.accountType === 'EQUITY' && input.retainedEarningsAccountIds.has(a.accountId) && !retainedPlaced) {
      retainedPlaced = true;
      lines.push({
        ...accountLine(a, -a.netDebitMinor + input.priorYearsResultMinor),
        kind: 'retained_earnings',
      });
      continue;
    }
    if (a.accountType === 'LIABILITY' && input.loanAccountIds?.has(a.accountId) === true && currentPortionLeft > 0n) {
      const owing = -a.netDebitMinor;
      const moved = owing <= 0n ? 0n : owing < currentPortionLeft ? owing : currentPortionLeft;
      if (moved > 0n) {
        currentPortionLeft -= moved;
        currentPortionMoved += moved;
        currentPortionIds.push(a.accountId);
      }
      lines.push(accountLine(a, owing - moved));
      continue;
    }
    lines.push(accountLine(a, -a.netDebitMinor));
  }

  // ── 2b. Borrowings due within a year ─────────────────────────────────────
  if (currentPortionMoved > 0n) {
    lines.push({
      key: 'loan_current_portion',
      label: 'Borrowings — due within one year',
      section: 'LIABILITY',
      kind: 'loan_current_portion',
      amountMinor: currentPortionMoved,
      accountIds: currentPortionIds,
      code: null,
    });
    reclassifications.push({
      kind: 'loan_current_portion',
      amountMinor: currentPortionMoved,
      detail: `${currentPortionMoved.toString()} (minor units) of borrowings falls due within twelve months on the loans' repayment schedules, so it is shown as a current liability.`,
    });
  }

  // ── 3. Tax, net ──────────────────────────────────────────────────────────
  if (taxIds.length > 0) {
    const net = taxRecoverableNet + taxPayableNet;
    const recoverable = taxRecoverableNet;
    const payable = -taxPayableNet;
    lines.push(
      net > 0n
        ? {
            key: 'net_tax', label: 'Tax recoverable, net of tax payable', section: 'ASSET',
            kind: 'net_tax', amountMinor: net, accountIds: taxIds, code: null,
          }
        : {
            key: 'net_tax', label: 'Tax payable, net of input tax recoverable', section: 'LIABILITY',
            kind: 'net_tax', amountMinor: -net, accountIds: taxIds, code: null,
          },
    );
    reclassifications.push({
      kind: 'net_tax',
      amountMinor: net > 0n ? net : -net,
      detail: `Output tax payable of ${payable.toString()} and input tax recoverable of ${recoverable.toString()} (minor units) are shown as one net ${net > 0n ? 'asset' : 'liability'}.`,
    });
  }

  // ── 4. Deposits ──────────────────────────────────────────────────────────
  if (depositsMinor > 0n) {
    lines.push({
      key: 'customer_deposits',
      label: 'Customer deposits and advances',
      section: 'LIABILITY',
      kind: 'customer_deposits',
      amountMinor: depositsMinor,
      accountIds: [...receivableAddBack.keys()].sort(),
      code: null,
    });
    reclassifications.push({
      kind: 'customer_deposits',
      amountMinor: depositsMinor,
      detail: `${String(inCredit.size)} customer(s) have paid more than they owe. Their credit is shown as a liability, and trade receivables are shown before it.`,
    });
  }

  // ── 5. Equity: earlier years not closed, and this year ───────────────────
  if (!retainedPlaced && input.priorYearsResultMinor !== 0n) {
    lines.push({
      key: 'retained_earnings',
      label: 'Retained earnings — earlier years, not yet closed',
      section: 'EQUITY',
      kind: 'retained_earnings',
      amountMinor: input.priorYearsResultMinor,
      accountIds: [],
      code: null,
    });
  }
  lines.push({
    key: 'profit_for_year',
    label: input.profitForYearMinor < 0n ? 'Loss for the year' : 'Profit for the year',
    section: 'EQUITY',
    kind: 'profit_for_year',
    amountMinor: input.profitForYearMinor,
    accountIds: [],
    code: null,
  });

  const grouped = groupByStatementLine(lines, input);
  const ordered = grouped
    .map((l, i) => ({ l, i }))
    .sort((x, y) => SECTION_ORDER[x.l.section] - SECTION_ORDER[y.l.section] || x.i - y.i)
    .map((x) => x.l);

  let asset = 0n;
  let liability = 0n;
  let equity = 0n;
  for (const l of ordered) {
    if (l.section === 'ASSET') asset += l.amountMinor;
    else if (l.section === 'LIABILITY') liability += l.amountMinor;
    else equity += l.amountMinor;
  }
  const difference = asset - (equity + liability);
  return {
    lines: ordered,
    reclassifications,
    assetMinor: asset,
    liabilityMinor: liability,
    equityMinor: equity,
    equityAndLiabilitiesMinor: equity + liability,
    balanced: difference === 0n,
    differenceMinor: difference,
  };
}

/**
 * Plain account lines whose account points at a statement line become one
 * line per statement line, at the place of its first account. A line whose
 * section disagrees with its account's (an asset pointed at a liability
 * heading) is NOT grouped: a mis-keyed account stays visible on its own line
 * rather than silently moving sides. Derived lines (net tax, deposits,
 * overdrafts, retained earnings, the year's result) are never grouped.
 */
function groupByStatementLine(lines: readonly PresentedLine[], input: PresentationInput): PresentedLine[] {
  const defs = new Map((input.statementLines ?? []).map((d) => [d.code, d]));
  if (defs.size === 0) return [...lines];
  const keyOf = new Map(input.accounts.map((a) => [a.accountId, a.reportLineKey]));
  const out: PresentedLine[] = [];
  const at = new Map<string, number>();
  for (const l of lines) {
    const def = l.kind === 'account' && l.accountIds.length === 1 ? defs.get(keyOf.get(l.accountIds[0]!) ?? '') : undefined;
    if (def === undefined || def.section !== l.section) {
      out.push(l);
      continue;
    }
    const i = at.get(def.code);
    if (i === undefined) {
      at.set(def.code, out.length);
      out.push({
        key: `line:${def.code}`, label: def.label, section: def.section, kind: 'statement_line',
        amountMinor: l.amountMinor, accountIds: [...l.accountIds], code: null,
      });
    } else {
      const g = out[i]!;
      out[i] = { ...g, amountMinor: g.amountMinor + l.amountMinor, accountIds: [...g.accountIds, ...l.accountIds] };
    }
  }
  return out;
}

function accountLine(a: AccountBalance, amountMinor: bigint): PresentedLine {
  return {
    key: `account:${a.accountId}`,
    label: a.name,
    section: a.accountType,
    kind: 'account',
    amountMinor,
    accountIds: [a.accountId],
    code: a.code,
  };
}

// ---------------------------------------------------------------------------
// Reading it from the ledger
// ---------------------------------------------------------------------------

export class StatementError extends Error {
  constructor(readonly code: 'NO_FISCAL_YEAR', message: string) {
    super(message);
    this.name = 'StatementError';
  }
}

export interface BalanceSheetAsAtQuery {
  /** The business date the sheet is drawn up at, inclusive. */
  readonly asAt: string;
  /** Narrow to locations. A narrowed sheet is indicative only. */
  readonly locationIds?: readonly string[];
}

export interface BalanceSheetAsAt extends PresentedBalanceSheet {
  readonly asAt: string;
  readonly fiscalYear: { readonly code: string; readonly startsOn: string; readonly endsOn: string };
  /**
   * True when narrowed to locations: shared accounts such as the bank are
   * not any one outlet's, so a location's sheet is a guide, not a statement.
   */
  readonly indicative: boolean;
}

export async function balanceSheetAsAt(tx: Queryable, q: BalanceSheetAsAtQuery): Promise<BalanceSheetAsAt> {
  const fy = await tx.query<{ fy_code: string; starts_on: string; ends_on: string }>(
    `select fy_code, starts_on::text, ends_on::text from app.fiscal_year
      where $1::date between starts_on and ends_on`,
    [q.asAt],
  );
  const year = fy.rows[0];
  if (year === undefined) {
    throw new StatementError(
      'NO_FISCAL_YEAR',
      `no fiscal year contains ${q.asAt}, so profit for the year cannot be told from earlier years`,
    );
  }
  const locs = q.locationIds !== undefined && q.locationIds.length > 0 ? [...q.locationIds] : null;

  // One scope for every read below: posted, not a closing entry, dated up to
  // the date, in the locations asked for. The same filter on every query is
  // what makes the two sides describe one ledger.
  const SCOPE = `e.status = 'posted' and e.source_kind <> '${CLOSING_SOURCE_KIND}'
     and e.document_date <= $1::date
     and ($2::uuid[] is null or l.location_id = any($2::uuid[]))`;
  const FROM = `app.journal_line l
     join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
     join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id`;

  const accounts = await tx.query<{
    id: string; code: string; name: string; account_type: BalanceSheetSection;
    control_account_kind: string | null; report_line_key: string; net: string;
  }>(
    `select a.id, a.code, a.name, a.account_type, a.control_account_kind, a.report_line_key,
            (sum(l.debit_minor) - sum(l.credit_minor))::text as net
       from ${FROM}
      where ${SCOPE} and a.account_type in ('ASSET','LIABILITY','EQUITY')
      group by a.id, a.code, a.name, a.account_type, a.control_account_kind, a.report_line_key`,
    [q.asAt, locs],
  );

  const pl = await tx.query<{ prior: string; current: string }>(
    `select coalesce(sum(l.debit_minor - l.credit_minor) filter (where e.document_date < $3::date), 0)::text as prior,
            coalesce(sum(l.debit_minor - l.credit_minor) filter (where e.document_date >= $3::date), 0)::text as current
       from ${FROM}
      where ${SCOPE} and a.account_type in ('INCOME','EXPENSE')`,
    [q.asAt, locs, year.starts_on],
  );

  const receivables = await tx.query<{ account_id: string; counterparty_id: string | null; net: string }>(
    `select l.account_id, l.counterparty_id, (sum(l.debit_minor) - sum(l.credit_minor))::text as net
       from ${FROM}
      where ${SCOPE} and a.control_account_kind = 'AR'
      group by l.account_id, l.counterparty_id`,
    [q.asAt, locs],
  );

  const roles = await tx.query<{ posting_role: string; account_id: string }>(
    `select distinct posting_role, account_id from app.gl_account_mapping
      where posting_role in ('INPUT_TAX','OUTPUT_TAX','RETAINED_EARNINGS')`,
  );

  const loanIds = await tx.query<{ account_id: string }>(
    `select distinct account_id from app.gl_account_mapping where posting_role = 'LOAN_PAYABLE'`,
  );
  // The schedules belong to the company, not an outlet: a location's sheet
  // shows its borrowings undivided.
  const currentPortion = locs === null ? await loansCurrentPortion(tx, q.asAt) : 0n;

  const statementLines = await tx.query<{ code: string; section: BalanceSheetSection; label: string; sort_order: number }>(
    `select code, section, label, sort_order from platform.statement_line where statement = 'BS' order by sort_order`,
  );

  const presented = presentBalanceSheet({
    accounts: accounts.rows.map((r) => ({
      accountId: r.id,
      code: r.code,
      name: r.name,
      accountType: r.account_type,
      controlKind: r.control_account_kind,
      netDebitMinor: BigInt(r.net),
      reportLineKey: r.report_line_key,
    })),
    statementLines: statementLines.rows.map((r) => ({
      code: r.code, section: r.section, label: r.label, sortOrder: Number(r.sort_order),
    })),
    receivablesByCounterparty: receivables.rows.map((r) => ({
      accountId: r.account_id,
      counterpartyId: r.counterparty_id,
      netDebitMinor: BigInt(r.net),
    })),
    loanAccountIds: new Set(loanIds.rows.map((r) => r.account_id)),
    loanCurrentPortionMinor: currentPortion,
    taxAccountIds: new Set(
      roles.rows.filter((r) => r.posting_role !== 'RETAINED_EARNINGS').map((r) => r.account_id),
    ),
    retainedEarningsAccountIds: new Set(
      roles.rows.filter((r) => r.posting_role === 'RETAINED_EARNINGS').map((r) => r.account_id),
    ),
    // Income and expense in their natural direction: a profit is a credit.
    priorYearsResultMinor: -BigInt(pl.rows[0]!.prior),
    profitForYearMinor: -BigInt(pl.rows[0]!.current),
  });

  return {
    ...presented,
    asAt: q.asAt,
    fiscalYear: { code: year.fy_code, startsOn: year.starts_on, endsOn: year.ends_on },
    indicative: locs !== null,
  };
}
