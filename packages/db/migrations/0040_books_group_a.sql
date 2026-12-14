-- ============================================================================
-- 0040 — BOOKS, GROUP A: more documents reach the ledger, and goods receipts
--        can carry the supplier's VAT.
--
-- Three things, all of them MECHANISM (the §2.8 line 0015 drew still holds —
-- not one account and not one mapping row is written here):
--
--   1. INPUT TAX ON A GOODS RECEIPT, behind a tenant switch.
--      `app.books_setting` is the switch. `app.goods_receipt_tax_line` is what
--      a receipt records when it is on: the tax the supplier's invoice
--      charged, one row per tax code, exactly as `sale_tax_line` records what
--      a sale charged. Purchasing captured NO tax at all before this file, so
--      every receipt's VAT was either lost or buried in the stock cost.
--
--   2. A fourth mapping scope, `expense_category`, so an expense posts to the
--      account its category maps to (rent to rent, fuel to transport).
--
--   3. Two posting roles the new rules emit: OPERATING_EXPENSE (an expense
--      paid) and BAD_DEBT_EXPENSE (a receivable written off).
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1a. The capability that flips the switch.
--
-- Sensitive: turning capture OFF means every later receipt books its VAT
-- into stock cost instead of reclaiming it, which moves margin and the VAT
-- position. Fresh authorisation is not demanded — it is a books setting, not
-- a payment — but it is an Accounts act and only an Accounts act.
-- ----------------------------------------------------------------------------
insert into platform.permission
  (code, domain, description, is_sensitive, requires_fresh_authorization, bound_schema, offline_mode)
values
  ('books.settings.manage', 'books',
   'Change how the books record things — for now, whether goods receipts capture the VAT on the supplier''s invoice.',
   true, false, null, 'never')
on conflict (code) do nothing;


-- ----------------------------------------------------------------------------
-- 1b. app.books_setting — APPEND-ONLY. The current setting is the latest row.
--
-- A setting that is UPDATEd in place answers "what is it now" and nothing
-- else. Recorded as a history instead, it also answers the question an
-- auditor asks first: "receipts from March carry no VAT — was capture off
-- then, and who turned it off?" No row at all means capture is OFF, which is
-- the safe default: a tenant that is not VAT-registered cannot reclaim input
-- tax, and for it the price paid IS the cost.
--
-- Server-only (offline_mode 'never'), in no sync bucket. A device reads the
-- setting through the API and caches it; a receipt queued offline while the
-- cache is stale is still ACCEPTED (see receiving.ts), because the supplier's
-- invoice is a fact whatever the switch said.
-- ----------------------------------------------------------------------------
create table app.books_setting (
  tenant_id            uuid        not null references platform.tenant (id),
  id                   uuid        not null,
  write_id             uuid        not null,
  hlc                  app.hlc     not null,
  created_at           timestamptz not null default transaction_timestamp(),
  updated_at           timestamptz not null default transaction_timestamp(),
  deleted_at           timestamptz,
  capture_purchase_tax boolean     not null,
  changed_by           uuid        not null,   -- from the verified token
  reason               text,
  constraint bs_deleted_never check (deleted_at is null),
  constraint bs_reason_shape check (reason is null or length(btrim(reason)) between 1 and 200),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id)
    deferrable initially immediate
);
create index books_setting_latest_ix on app.books_setting (tenant_id, created_at desc, id desc);
select app.apply_tenant_rls('app.books_setting');
revoke update, delete on app.books_setting from app_user;
create trigger books_setting_append_only
  before update or delete on app.books_setting
  for each row execute function app.forbid_mutation();

comment on table app.books_setting is
  'Books settings history (0040). Append-only; the latest row is the current setting; no row = capture off.';


-- ----------------------------------------------------------------------------
-- 1c. app.goods_receipt_tax_line — the supplier's tax, per tax code.
--
-- HEADER level, not per receipt line, because that is how a supplier's tax
-- invoice states it and the invoice is the authority: the figures are ENTERED
-- from it, never computed from the pack's rates. A computed figure that
-- disagreed with the invoice by a pesewa would be a reclaim GRA can refuse.
--
-- `input_deductible` is SNAPSHOTTED from `platform.tax_code` when the receipt
-- is recorded, the way a sale snapshots its rate row: a later change to the
-- pack must not restate whether a March receipt's levy was reclaimable.
-- A deductible component posts to INPUT_TAX; a non-deductible one is part of
-- what the goods cost and is capitalised into inventory (see rules.ts).
-- ----------------------------------------------------------------------------
create table app.goods_receipt_tax_line (
  tenant_id        uuid        not null references platform.tenant (id),
  id               uuid        not null,
  write_id         uuid        not null,
  hlc              app.hlc     not null,
  created_at       timestamptz not null default transaction_timestamp(),
  updated_at       timestamptz not null default transaction_timestamp(),
  deleted_at       timestamptz,
  goods_receipt_id uuid        not null,
  tax_code         text        not null,
  tax_minor        app.money_minor not null,
  input_deductible boolean     not null,
  constraint grt_deleted_never check (deleted_at is null),
  constraint grt_positive check (tax_minor > 0),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id)
    deferrable initially immediate,
  foreign key (tenant_id, goods_receipt_id) references app.goods_receipt (tenant_id, id)
    deferrable initially immediate
);
create unique index goods_receipt_tax_line_uq
  on app.goods_receipt_tax_line (tenant_id, goods_receipt_id, tax_code);
select app.apply_tenant_rls('app.goods_receipt_tax_line');
revoke update, delete on app.goods_receipt_tax_line from app_user;
create trigger goods_receipt_tax_line_append_only
  before update or delete on app.goods_receipt_tax_line
  for each row execute function app.forbid_mutation();

comment on table app.goods_receipt_tax_line is
  'Tax charged on a goods receipt''s supplier invoice, per tax code (0040). Entered from the invoice, never computed. Append-only.';


-- ----------------------------------------------------------------------------
-- 2. The expense_category mapping scope.
--
-- Resolution stays MOST-SPECIFIC-FIRST (mapping.ts): a category scope —
-- product or expense — beats a location scope, which beats the tenant
-- default. A tenant can therefore map "every expense" to one general account
-- on day one and split rent, fuel and electricity out as the accountant asks.
-- ----------------------------------------------------------------------------
alter table app.gl_account_mapping drop constraint gam_scope;
alter table app.gl_account_mapping add constraint gam_scope
  check (scope_kind in ('tenant','location','product_category','expense_category'));


-- ----------------------------------------------------------------------------
-- 3. The roles the new rules emit. Platform vocabulary; no tenant account.
-- ----------------------------------------------------------------------------
insert into platform.posting_role_catalog
  (posting_role, description, required_account_type, required_control_kind, required_when_feature)
values
  ('OPERATING_EXPENSE', 'A business expense paid (rent, fuel, utilities). The expense CATEGORY selects the account via the mapping.', 'EXPENSE', null, null),
  ('BAD_DEBT_EXPENSE',  'A receivable written off. Direct write-off: there is no credit-loss allowance yet.', 'EXPENSE', null, 'CREDIT_SALES')
on conflict (posting_role) do nothing;
