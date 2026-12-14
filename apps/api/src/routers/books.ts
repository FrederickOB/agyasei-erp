/**
 * BOOKS SETTINGS — how the books record things, as tenant configuration.
 *
 * One setting so far (0040): whether goods receipts capture the VAT on the
 * supplier's invoice. ON for a VAT-registered business, which reclaims input
 * tax; OFF (the default, and the answer when no row exists) for one that
 * cannot, for which the price paid IS the cost.
 *
 * ── WHO MAY READ IT, AND WHO MAY CHANGE IT ────────────────────────────────
 * Reading is open to anyone signed in to the tenant, because the person who
 * needs it is the one standing at the truck: the receiving form shows the tax
 * fields or does not. It discloses one boolean and no money.
 * Changing it is `books.settings.manage` at the tenant root — an Accounts act,
 * because it moves margin and the VAT position for every receipt after it.
 *
 * ── HISTORY, NOT A FLAG ───────────────────────────────────────────────────
 * Every change appends a row (migration 0040) and the latest row is the
 * setting, so "receipts from March carry no VAT — was capture off then, and
 * who turned it off?" has an answer. Setting it to what it already is writes
 * nothing.
 */
import { setPurchaseTaxCaptureInput } from '@erp/contracts';
import { deterministicUuid } from '@erp/db';
import type { Queryable } from '../db.js';
import { runIdempotent } from '../pipeline.js';
import { permissionProcedure, router, tenantProcedure } from '../trpc.js';
import { booksGroupBProcedures } from './books-group-b.js';
import { booksGroupCProcedures } from './books-group-c.js';

export interface BooksSettings {
  readonly capturePurchaseTax: boolean;
  /** When the current setting was made; null when it has never been set. */
  readonly changedAt: string | null;
  readonly changedBy: string | null;
  readonly reason: string | null;
  [key: string]: string | boolean | null;
}

export async function loadBooksSettings(tx: Queryable): Promise<BooksSettings> {
  const r = await tx.query<{ capture_purchase_tax: boolean; changed_at: string; changed_by: string; reason: string | null }>(
    `select capture_purchase_tax,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as changed_at,
            changed_by, reason
       from app.books_setting
      order by created_at desc, id desc
      limit 1`,
  );
  const row = r.rows[0];
  if (row === undefined) return { capturePurchaseTax: false, changedAt: null, changedBy: null, reason: null };
  return {
    capturePurchaseTax: row.capture_purchase_tax,
    changedAt: row.changed_at,
    changedBy: row.changed_by,
    reason: row.reason,
  };
}

export const booksRouter = router({
  settings: tenantProcedure.query(async ({ ctx }) =>
    ctx.deps.runner.withTenant(ctx.identity.tenantId, (tx) => loadBooksSettings(tx)),
  ),

  setPurchaseTaxCapture: permissionProcedure({ code: 'books.settings.manage', at: 'tenant' })
    .input(setPurchaseTaxCaptureInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const result = await runIdempotent<BooksSettings>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.settings.set', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const current = await loadBooksSettings(tx);
          if (current.capturePurchaseTax === input.enabled && current.changedAt !== null) {
            return { response: current, apply: async () => {} };
          }
          return {
            // The new row's timestamp is the write's; the response carries the
            // setting as it now stands rather than re-reading after the insert.
            response: {
              capturePurchaseTax: input.enabled,
              changedAt: new Date().toISOString(),
              changedBy: ctx.identity.userId,
              reason: input.reason ?? null,
            },
            apply: async (atx) => {
              await atx.query(
                `insert into app.books_setting
                   (tenant_id, id, write_id, hlc, capture_purchase_tax, changed_by, reason)
                 values ($1,$2,$3,$4,$5,$6,$7)`,
                [
                  tenantId,
                  deterministicUuid(key, 'books_setting'),
                  key,
                  ctx.deps.clock.next(),
                  input.enabled,
                  ctx.identity.userId,
                  input.reason ?? null,
                ],
              );
            },
          };
        },
      );
      return result.response;
    }),

  // Group B (0041): payroll and tax payments, the credit-loss allowance,
  // supplier invoices, landed costs, the opening position, policy and chart.
  ...booksGroupBProcedures,
  ...booksGroupCProcedures,
});
