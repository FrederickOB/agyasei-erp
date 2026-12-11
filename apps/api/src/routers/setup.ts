/**
 * `setup.checklist` — what a new business still has to do before it trades
 * (onboarding proposal §3.4, PR D). READ-ONLY and computed on every call from
 * the tenant's own rows; there is no "step completed" flag to drift out of
 * date, and nothing here gates anything. The gates live where they always
 * did: the POS refuses to number a receipt with no counter, and activation
 * refuses while a tax rate awaits a practitioner (§2.8).
 *
 * Seven steps: locations, catalogue, opening stock, staff and devices, receipt
 * numbering, books, go-live. BOOKS is the one the proposal promised as a
 * blocking item for a template that ships no chart of accounts (the generic
 * one): with no postable account every sale is still recorded and opens a
 * posting exception, so nothing is lost, but the books cannot go live until a
 * chart reviewed by a qualified accountant is installed (CLAUDE.md §2.8). It
 * blocks the LEDGER, not trading, so it does not gate activation. Counts only — no names, no figures, no money — and every
 * query runs inside the caller's own tenant context, so a second tenant's
 * rows are not merely filtered out but unreachable (RLS, §2.1).
 *
 * "Receipt header" in the proposal became RECEIPT NUMBERING here: the header a
 * receipt prints today is the location's name and the tenant's legal name,
 * neither of which can be missing, while a selling location with no receipt
 * counter genuinely cannot trade.
 */
import { activationReadiness } from '../operator/registry.js';
import { router } from '../trpc.js';
import { adminProcedure } from './admin.js';

/** The device allocates receipt blocks under this key (web data/sequence.ts). */
const RECEIPT_KEY = 'RECEIPT';

export const setupRouter = router({
  checklist: adminProcedure.query(async ({ ctx }) => {
    const tenantId = ctx.identity.tenantId;
    return ctx.deps.runner.withTenant(tenantId, async (tx) => {
      const count = async (sql: string, params: unknown[] = []): Promise<number> => {
        const r = await tx.query<{ n: string }>(sql, params);
        return Number(r.rows[0]?.n ?? '0');
      };

      const outlets = await count(
        `select count(*)::text as n from app.location where kind = 'OUTLET' and is_active and deleted_at is null`,
      );
      const products = await count(`select count(*)::text as n from app.product where deleted_at is null`);
      const priced = await count(
        `select count(distinct pli.product_id)::text as n
           from app.price_list_item pli
           join app.price_list pl on pl.id = pli.price_list_id and pl.deleted_at is null
          where pli.deleted_at is null`,
      );
      const stocked = await count(
        `select count(distinct soh.location_id)::text as n
           from app.stock_on_hand soh
           join app.location l on l.id = soh.location_id and l.kind in ('OUTLET', 'WAREHOUSE')
          where soh.qty_on_hand <> 0`,
      );
      const people = await count(`select count(*)::text as n from app.user_account where status = 'ACTIVE' and deleted_at is null`);
      const devices = await count(`select count(*)::text as n from app.device where status = 'active' and deleted_at is null`);
      const sellingDevices = await count(
        `select count(distinct d.id)::text as n
           from app.device d
           join app.device_location_scope s on s.device_id = d.id and s.deleted_at is null
           join app.location_closure c on c.ancestor_id = s.location_id
           join app.location l on l.id = c.descendant_id and l.kind = 'OUTLET' and l.is_active and l.deleted_at is null
          where d.status = 'active' and d.deleted_at is null`,
      );
      const missing = await tx.query<{ id: string; code: string; name: string }>(
        `select l.id, l.code, l.name
           from app.location l
          where l.kind = 'OUTLET' and l.is_active and l.deleted_at is null
            and not exists (
              select 1 from app.sequence_counter sc
               where sc.location_id = l.id and sc.sequence_key = $1 and sc.deleted_at is null)
          order by l.code`,
        [RECEIPT_KEY],
      );

      const accounts = await count(`select count(*)::text as n from app.gl_account where is_active and is_postable`);

      const reg = await tx.query<{ status: string; jurisdiction_code: string }>(
        `select status, jurisdiction_code from platform.tenant where id = $1`,
        [tenantId],
      );
      const tenant = reg.rows[0];
      const readiness = tenant
        ? await activationReadiness(tx, tenant.jurisdiction_code)
        : { ratesInForce: 0, unconfirmedTaxCodes: [] as string[], canActivate: false };
      const status = tenant?.status ?? 'unknown';

      return {
        tenantStatus: status,
        steps: {
          locations: { done: outlets > 0, outlets },
          catalogue: { done: products > 0 && priced > 0, products, priced },
          openingStock: { done: stocked > 0, locationsWithStock: stocked },
          staffAndDevices: { done: sellingDevices > 0, people, devices, sellingDevices },
          receiptNumbering: {
            done: outlets > 0 && missing.rows.length === 0,
            missing: missing.rows.map((m) => ({ id: m.id, code: m.code, name: m.name })),
          },
          books: { done: accounts > 0, postableAccounts: accounts },
          goLive: {
            done: status === 'active',
            ratesInForce: readiness.ratesInForce,
            unconfirmedTaxCodes: readiness.unconfirmedTaxCodes,
          },
        },
      };
    });
  }),
});
