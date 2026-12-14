-- ============================================================================
-- 0043 — Group A leftovers: opening balances per customer and per supplier
-- ============================================================================
--
-- The opening position (0041) refused a typed figure on a control account,
-- rightly: a receivables balance with no names behind it can never be
-- collected, aged or reconciled. This migration gives it the names.
--
--   · RECEIVABLE — what one customer owed on the day, where the debt sits.
--     The same figure opens the customer's credit ledger as a CHARGE entry
--     (source_kind 'OPENING', source_id the opening position), so balance,
--     ageing and the credit limit all see it from the first day, and the
--     receivables control equals the sum of the customers by construction.
--   · PAYABLE — what was owed to one supplier. The same figure opens an
--     unpaid `supplier_invoice` carrying `opening_balance_id`, so a supplier
--     payment allocates against it like any other bill. Such an invoice is
--     posted BY the opening position, never by the supplier-invoice sweep
--     (it matched no goods receipt: there is no goods-received-not-invoiced
--     balance for it to clear).
--
-- Stock adjustments and transfers need no schema: they post from
-- `app.stock_movement` (sweep.ts, `sweepStockPostings`).
-- ============================================================================

alter table app.opening_balance_line drop constraint opening_balance_line_kind_check;
alter table app.opening_balance_line drop constraint obl_account;
alter table app.opening_balance_line drop constraint obl_category;

alter table app.opening_balance_line
  add column customer_id uuid,
  add column supplier_id uuid;

alter table app.opening_balance_line
  add constraint obl_kind check (kind in ('STOCK','CASH','TYPED','RECEIVABLE','PAYABLE')),
  -- Stock and the two counterparty kinds post through roles, not a named account.
  add constraint obl_account check ((kind in ('STOCK','RECEIVABLE','PAYABLE')) = (account_id is null)),
  add constraint obl_category check (kind = 'STOCK' or product_category_id is null),
  add constraint obl_customer check ((kind = 'RECEIVABLE') = (customer_id is not null)),
  add constraint obl_supplier check ((kind = 'PAYABLE') = (supplier_id is not null)),
  -- A customer opens owing (a debit); a supplier opens owed (a credit). An
  -- advance either way is not an opening balance this form can carry.
  add constraint obl_receivable_debit check (kind <> 'RECEIVABLE' or credit_minor = 0),
  add constraint obl_payable_credit check (kind <> 'PAYABLE' or debit_minor = 0),
  add foreign key (tenant_id, customer_id) references app.customer (tenant_id, id),
  add foreign key (tenant_id, supplier_id) references app.supplier (tenant_id, id);

alter table app.supplier_invoice
  add column opening_balance_id uuid,
  add foreign key (tenant_id, opening_balance_id) references app.opening_balance (tenant_id, id);

comment on column app.supplier_invoice.opening_balance_id is
  'Set when the bill was owed on the day the books opened (0043): the opening position posts it, not the supplier-invoice sweep.';
