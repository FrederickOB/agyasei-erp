/**
 * Whether the receiving form asks for the supplier's input tax, and which tax
 * codes it may ask about — both read from SYNCED rows, so the answer holds
 * with the radio off.
 *
 * `books_setting` is append-only (0040): the latest row by `created_at` is the
 * setting, and no row at all means OFF. `tax_code` is the tenant's own
 * jurisdiction pack (the `jurisdiction_pack` bucket carries no other), so no
 * code here names a country (CLAUDE.md §2.5).
 *
 * This is a FORM setting. The server accepts tax lines on any receipt whatever
 * the switch says, so a receipt queued before somebody flipped it still lands.
 */
import type { DbExecutor } from '../db';

export interface PurchaseTaxCode {
  readonly code: string;
  readonly name: string;
  /** Recoverable against output tax; otherwise it is part of the goods' cost. */
  readonly inputDeductible: boolean;
}

export interface PurchaseTaxSetup {
  readonly capture: boolean;
  readonly codes: readonly PurchaseTaxCode[];
}

/** SQLite carries a Postgres boolean as an integer; anything else is OFF. */
function truthy(value: unknown): boolean {
  return value === 1 || value === 1n || value === '1' || value === 'true';
}

export async function readPurchaseTaxSetup(db: DbExecutor): Promise<PurchaseTaxSetup> {
  const setting = await db.getAll(
    'SELECT capture_purchase_tax FROM books_setting ORDER BY created_at DESC, id DESC LIMIT 1',
  );
  const capture = truthy(setting[0]?.['capture_purchase_tax']);
  if (!capture) return { capture: false, codes: [] };

  const rows = await db.getAll('SELECT code, name, input_deductible FROM tax_code ORDER BY code');
  return {
    capture: true,
    codes: rows.map((r) => ({
      code: String(r['code']),
      name: String(r['name']),
      inputDeductible: truthy(r['input_deductible']),
    })),
  };
}
