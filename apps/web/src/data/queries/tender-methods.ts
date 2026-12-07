/**
 * The tenant's tender methods, as the counter offers them (04 §4.8).
 *
 * A method's `name` is the TENANT's word and is only ever rendered. What the
 * counter reasons about is platform vocabulary the server derives from the
 * method's posting role:
 *
 *   isCash       the money goes in the drawer — change can be given, and
 *                cash-up counts it;
 *   isOnAccount  the money is the customer's debt — it needs a customer and
 *                `sale.record.credit`, and it settles ON_ACCOUNT on the wire;
 *   requiresReference  the tenant wants a transaction id or cheque number.
 *
 * Nothing here — or anywhere in the client — compares a code or a name to a
 * string (CLAUDE.md §2.9; `tests/no-hardcoded-vocabulary.test.ts`).
 *
 * ALL THREE ARE DERIVED FROM `posting_role`, through the same contract table
 * the server checks a sale against — never from the synced `is_cash` /
 * `is_on_account` columns. Those are generated columns, which Postgres logical
 * replication (before 18) leaves out of every change it streams, so on a real
 * device they arrive NULL for any method created or edited after PowerSync's
 * initial snapshot. Reading them sent credit sales as IMMEDIATE and the server
 * refused every one (`tests/tender-role-derivation.test.ts`).
 */
import {
  DRAWER_CASH_POSTING_ROLE,
  POSTING_ROLE_SETTLEMENT,
  TENDER_POSTING_ROLES,
  isTenderPostingRole,
  type TenderPostingRole,
  type TenderSettlement,
} from '@erp/contracts';
import type { DbExecutor, DbRow } from '../db';

export interface TenderMethod {
  readonly id: string;
  /**
   * What the app shows for it (`tenderLabel`): the tenant's own name, or
   * "Credit" for a method whose money is the customer's debt. Render it;
   * never test it.
   */
  readonly name: string;
  readonly isCash: boolean;
  readonly isOnAccount: boolean;
  readonly requiresReference: boolean;
  /** The platform settlement this method's lines carry on the wire. */
  readonly settlement: TenderSettlement;
}

function flag(v: unknown): boolean {
  return v === 1 || v === '1' || v === true;
}

/**
 * What the app CALLS a method whose money is the customer's debt, whatever
 * the tenant named its row. A product decision (7 December 2026): every
 * screen, receipt and report says "Credit" for it. Chosen from the posting
 * ROLE, so no method's name is ever compared to anything (§8.9), and it is
 * the same for every tenant (CLAUDE.md §2.9).
 */
export const CREDIT_TENDER_LABEL = 'Credit';

/** The name to show for a method: its tenant's name, or the credit label. */
export function tenderLabel(tenantName: string, isOnAccount: boolean): string {
  return isOnAccount ? CREDIT_TENDER_LABEL : tenantName;
}

/** `tenderLabel` straight off a row that carries `name` and `posting_role`. */
export function tenderLabelForRow(name: unknown, postingRole: unknown, fallback = 'Payment'): string {
  const tenantName = typeof name === 'string' && name.length > 0 ? name : fallback;
  return tenderLabel(tenantName, tenderRoleFacts(postingRole)?.isOnAccount ?? false);
}

/** What a posting role means at the counter. */
export interface TenderRoleFacts {
  readonly isCash: boolean;
  readonly isOnAccount: boolean;
  readonly settlement: TenderSettlement;
}

/**
 * The counter's reading of a method's posting role. NULL for a role the
 * contract does not know: a method whose settlement cannot be stated honestly
 * is never offered (migration 0020's CHECK makes this unreachable on a real
 * tenant's rows).
 */
export function tenderRoleFacts(role: unknown): TenderRoleFacts | null {
  if (!isTenderPostingRole(role)) return null;
  const settlement = POSTING_ROLE_SETTLEMENT[role];
  return {
    isCash: role === DRAWER_CASH_POSTING_ROLE,
    isOnAccount: settlement === 'ON_ACCOUNT',
    settlement,
  };
}

/** The roles whose money is the customer's debt — for SQL that must filter on it. */
export const ON_ACCOUNT_POSTING_ROLES: readonly TenderPostingRole[] = TENDER_POSTING_ROLES.filter(
  (r) => POSTING_ROLE_SETTLEMENT[r] === 'ON_ACCOUNT',
);

function mapMethod(row: DbRow): TenderMethod | null {
  const facts = tenderRoleFacts(row['posting_role']);
  if (facts === null) return null;
  return {
    id: String(row['id']),
    name: tenderLabel(String(row['name'] ?? ''), facts.isOnAccount),
    ...facts,
    requiresReference: flag(row['requires_reference']),
  };
}

/** Every method this counter may offer, in the tenant's own order. */
export async function loadTenderMethods(db: DbExecutor): Promise<TenderMethod[]> {
  const rows = await db.getAll(
    `SELECT id, name, posting_role, requires_reference
       FROM tender_method
      WHERE COALESCE(is_active, 1) = 1
      ORDER BY COALESCE(sort_order, 0), name, id`,
  );
  return rows.flatMap((r) => {
    const m = mapMethod(r);
    return m === null ? [] : [m];
  });
}

/**
 * The drawer's own method — the first active cash method in the tenant's
 * order. Null when the tenant has none synced yet; the counter then says so
 * rather than guessing at an id.
 */
export async function defaultCashMethod(db: DbExecutor): Promise<TenderMethod | null> {
  const methods = await loadTenderMethods(db);
  return methods.find((m) => m.isCash) ?? null;
}

/** One method by id, active or not — a receipt names what was used. */
export async function tenderMethodById(db: DbExecutor, id: string): Promise<TenderMethod | null> {
  const rows = await db.getAll(
    `SELECT id, name, posting_role, requires_reference
       FROM tender_method WHERE id = ? LIMIT 1`,
    [id],
  );
  const row = rows[0];
  return row === undefined ? null : mapMethod(row);
}
