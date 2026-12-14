-- ============================================================================
-- 0041 — BOOKS, GROUP B: what the ledger can mostly work out, plus the gap.
--
-- Each item here pre-fills from data the system already holds and asks a
-- person only for what it cannot know:
--
--   · payroll payments      — what is owed comes from the posted pay period;
--                             a person gives the date, reference and account
--   · tax settlements       — the net payable is PROPOSED from the ledger;
--                             a person gives the date, reference, and the
--                             amount filed if it differs
--   · credit-loss allowance — ageing comes from the credit sub-ledger; the
--                             accountant gives a rate per band
--   · supplier invoices     — open pre-filled from their goods receipts
--   · landed costs          — duty, clearing and freight on a receipt
--   · opening balances      — stock and bank are derived; capital and
--                             retained earnings are typed, and must agree
--   · accounting policy     — costing method, landed-cost split and credit-loss
--                             rates: PROPOSED by anyone allowed, in force only
--                             once an accountant CONFIRMS (CLAUDE.md §2.8)
--   · chart approval        — the accountant's sign-off, recorded against a
--                             fingerprint of the chart it approved
--   · statement lines       — platform vocabulary a tenant's accounts point at
--
-- Every table is append-only. A correction is a new row (or, for a posted
-- document, a reversing entry), never an edit.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Permissions
-- ----------------------------------------------------------------------------
insert into platform.permission
  (code, domain, description, is_sensitive, requires_fresh_authorization, bound_schema, offline_mode)
values
  ('books.record', 'books',
   'Record accounting documents: payroll and tax payments, supplier invoices, landed costs, the credit-loss allowance and opening balances.',
   true, false, null, 'never'),
  ('books.policy.confirm', 'books',
   'Confirm accounting policy (costing method, landed-cost split, credit-loss rates) and approve the chart of accounts. For the qualified accountant.',
   true, false, null, 'never')
on conflict (code) do nothing;

-- ----------------------------------------------------------------------------
-- Posting roles
-- ----------------------------------------------------------------------------
insert into platform.posting_role_catalog
  (posting_role, description, required_account_type, required_control_kind, required_when_feature)
values
  ('STATED_CAPITAL', 'Capital the owners put in. Credited by the opening balances.', 'EQUITY', null, null),
  ('CREDIT_LOSS_ALLOWANCE', 'Allowance for receivables not expected to be collected. A contra-asset, credit balance.', 'ASSET', null, 'CREDIT_SALES'),
  ('ACCRUED_LANDED_COSTS', 'Duty, clearing and freight added to stock and not yet invoiced or paid.', 'LIABILITY', null, null),
  ('TAX_SETTLEMENT_DIFFERENCE', 'The difference between the tax filed and paid and the amount the ledger proposed.', 'EXPENSE', null, null)
on conflict (posting_role) do nothing;

-- ----------------------------------------------------------------------------
-- Statement lines — platform vocabulary
--
-- An account's `report_line_key` may name one of these, and the presented
-- balance sheet then groups it under that line. A key that names none keeps
-- the account on its own line. Labels are presentation; nothing branches on
-- a code.
-- ----------------------------------------------------------------------------
create table platform.statement_line (
  code       text     primary key,
  statement  text     not null check (statement in ('BS')),
  section    text     not null check (section in ('ASSET','LIABILITY','EQUITY')),
  term       text     check (term in ('CURRENT','NON_CURRENT')),
  label      text     not null,
  sort_order smallint not null
);
insert into platform.statement_line (code, statement, section, term, label, sort_order) values
  ('BS.PPE',    'BS', 'ASSET',     'NON_CURRENT', 'Property, plant and equipment', 10),
  ('BS.INTANG', 'BS', 'ASSET',     'NON_CURRENT', 'Intangible assets', 20),
  ('BS.INV',    'BS', 'ASSET',     'CURRENT',     'Inventories', 30),
  ('BS.TR',     'BS', 'ASSET',     'CURRENT',     'Trade receivables', 40),
  ('BS.OR',     'BS', 'ASSET',     'CURRENT',     'Other receivables and prepayments', 50),
  ('BS.CASH',   'BS', 'ASSET',     'CURRENT',     'Cash and bank balances', 60),
  ('BS.CAP',    'BS', 'EQUITY',    null,          'Stated capital', 70),
  ('BS.RES',    'BS', 'EQUITY',    null,          'Other reserves', 80),
  ('BS.RE',     'BS', 'EQUITY',    null,          'Retained earnings', 90),
  ('BS.LTB',    'BS', 'LIABILITY', 'NON_CURRENT', 'Borrowings, non-current', 110),
  ('BS.TP',     'BS', 'LIABILITY', 'CURRENT',     'Trade payables', 120),
  ('BS.CD',     'BS', 'LIABILITY', 'CURRENT',     'Customer deposits and advances', 130),
  ('BS.OP',     'BS', 'LIABILITY', 'CURRENT',     'Other payables and accruals', 140),
  ('BS.VAT',    'BS', 'LIABILITY', 'CURRENT',     'Tax payable, net of input tax recoverable', 150),
  ('BS.PAY',    'BS', 'LIABILITY', 'CURRENT',     'Payroll liabilities', 160),
  ('BS.TAX',    'BS', 'LIABILITY', 'CURRENT',     'Income tax payable', 170),
  ('BS.STB',    'BS', 'LIABILITY', 'CURRENT',     'Borrowings, current, and overdraft', 180);
-- Global reference data: read-only to the application, like the tax pack (0027).
revoke insert, update, delete, truncate, references, trigger on platform.statement_line from app_user;
grant select on platform.statement_line to app_user;

-- ----------------------------------------------------------------------------
-- Shared shape: every table below carries the standard tenant columns, is
-- tenant-isolated by RLS and refuses UPDATE and DELETE.
-- ----------------------------------------------------------------------------

-- ── Accounting policy ──────────────────────────────────────────────────────
create table app.books_policy (
  tenant_id     uuid        not null references platform.tenant (id),
  id            uuid        not null,
  write_id      uuid        not null,
  hlc           app.hlc     not null,
  created_at    timestamptz not null default transaction_timestamp(),
  updated_at    timestamptz not null default transaction_timestamp(),
  deleted_at    timestamptz,
  -- Null = not decided. Q16: the method is the accountant's.
  costing_method          text check (costing_method in ('WEIGHTED_AVERAGE')),
  landed_cost_allocation  text check (landed_cost_allocation in ('BY_VALUE')),
  -- The ageing band edges the rates were set against, and one rate per band
  -- (current, each band, the tail): length(rates) = length(days) + 2.
  credit_loss_band_days   smallint[],
  credit_loss_rates_bp    integer[],
  set_by        uuid        not null,
  note          text,
  confirmed_by  uuid,
  confirmed_at  timestamptz,
  constraint bp_deleted_never check (deleted_at is null),
  constraint bp_confirmed_pair check ((confirmed_by is null) = (confirmed_at is null)),
  constraint bp_rates_pair check ((credit_loss_band_days is null) = (credit_loss_rates_bp is null)),
  constraint bp_rates_len check (
    credit_loss_rates_bp is null
    or cardinality(credit_loss_rates_bp) = coalesce(cardinality(credit_loss_band_days), 0) + 2),
  constraint bp_rates_range check (
    credit_loss_rates_bp is null
    or (0 <= all (credit_loss_rates_bp) and 10000 >= all (credit_loss_rates_bp))),
  constraint bp_note_shape check (note is null or length(btrim(note)) between 1 and 500),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate
);
create index books_policy_latest_ix on app.books_policy (tenant_id, created_at desc, id desc);
comment on table app.books_policy is
  'Accounting policy versions (0041). Append-only; the latest row is the policy. A posting that depends on a decision refuses until the latest row is CONFIRMED.';

-- ── Payroll payments ───────────────────────────────────────────────────────
create table app.payroll_payment (
  tenant_id     uuid        not null references platform.tenant (id),
  id            uuid        not null,
  write_id      uuid        not null,
  hlc           app.hlc     not null,
  created_at    timestamptz not null default transaction_timestamp(),
  updated_at    timestamptz not null default transaction_timestamp(),
  deleted_at    timestamptz,
  pay_period_id uuid        not null,
  -- Which liability this pays: net pay to staff, or a remittance the bureau
  -- computed (employee tax, social security employee + employer, other).
  liability     text        not null check (liability in ('NET_PAY','EMPLOYEE_TAX','SOCIAL_SECURITY','OTHER_DEDUCTIONS')),
  amount_minor  app.money_minor not null check (amount_minor > 0),
  paid_on       date        not null,
  paid_from     text        not null check (paid_from in ('BANK','MOBILE_MONEY','CASH')),
  reference     text        not null check (length(btrim(reference)) between 1 and 80),
  location_id   uuid        not null,
  recorded_by   uuid        not null,
  constraint ppay_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, pay_period_id) references app.pay_period (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index payroll_payment_uq on app.payroll_payment (tenant_id, pay_period_id, liability);
comment on table app.payroll_payment is
  'A payroll liability paid (0041). The amount is what the posted period owes, never typed; a person gives date, account and reference.';

-- ── Tax settlements ────────────────────────────────────────────────────────
create table app.tax_settlement (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  -- Settles everything recorded up to and including this date.
  through_date       date        not null,
  -- What the ledger held, net of earlier settlements, and therefore cleared.
  -- Totals of the per-location lines below.
  output_minor       bigint      not null,
  input_minor        bigint      not null,
  proposed_net_minor bigint      not null,
  -- What was filed and paid. Differs from the proposal only when the return did.
  paid_minor         app.money_minor not null check (paid_minor >= 0),
  paid_on            date        not null,
  paid_from          text        not null check (paid_from in ('BANK','MOBILE_MONEY','CASH')),
  reference          text        not null check (length(btrim(reference)) between 1 and 80),
  location_id        uuid        not null,
  recorded_by        uuid        not null,
  constraint ts_deleted_never check (deleted_at is null),
  constraint ts_paid_after check (paid_on >= through_date),
  constraint ts_proposed check (proposed_net_minor = output_minor - input_minor),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index tax_settlement_uq on app.tax_settlement (tenant_id, through_date);
comment on table app.tax_settlement is
  'Sales tax settled with the authority (0041). The net is proposed from the ledger; a person supplies date, reference and the filed amount.';

-- What the settlement cleared at each location. Recorded at the moment of the
-- proposal, so a sale that syncs late with a date inside the settled range is
-- neither lost nor settled twice: it stays on the tax accounts and the NEXT
-- proposal (balance less everything these lines already cleared) picks it up.
create table app.tax_settlement_line (
  tenant_id         uuid        not null references platform.tenant (id),
  id                uuid        not null,
  write_id          uuid        not null,
  hlc               app.hlc     not null,
  created_at        timestamptz not null default transaction_timestamp(),
  updated_at        timestamptz not null default transaction_timestamp(),
  deleted_at        timestamptz,
  tax_settlement_id uuid        not null,
  location_id       uuid        not null,
  output_minor      bigint      not null,
  input_minor       bigint      not null,
  constraint tsl_deleted_never check (deleted_at is null),
  constraint tsl_not_nil check (output_minor <> 0 or input_minor <> 0),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, tax_settlement_id) references app.tax_settlement (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index tax_settlement_line_uq on app.tax_settlement_line (tenant_id, tax_settlement_id, location_id);

-- ── Credit-loss allowance ──────────────────────────────────────────────────
create table app.credit_loss_allowance_run (
  tenant_id        uuid        not null references platform.tenant (id),
  id               uuid        not null,
  write_id         uuid        not null,
  hlc              app.hlc     not null,
  created_at       timestamptz not null default transaction_timestamp(),
  updated_at       timestamptz not null default transaction_timestamp(),
  deleted_at       timestamptz,
  as_at            date        not null,
  policy_id        uuid        not null,
  required_minor   app.money_minor not null check (required_minor >= 0),
  previous_minor   app.money_minor not null check (previous_minor >= 0),
  -- required − previous: positive raises the allowance, negative releases it.
  delta_minor      bigint      not null,
  location_id      uuid        not null,
  recorded_by      uuid        not null,
  constraint clar_deleted_never check (deleted_at is null),
  constraint clar_delta check (delta_minor = required_minor - previous_minor),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, policy_id) references app.books_policy (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index credit_loss_allowance_run_uq on app.credit_loss_allowance_run (tenant_id, as_at);
comment on table app.credit_loss_allowance_run is
  'The credit-loss allowance brought to what the confirmed rates require, as at a date (0041).';

-- ── Supplier invoices ──────────────────────────────────────────────────────
create table app.supplier_invoice (
  tenant_id    uuid        not null references platform.tenant (id),
  id           uuid        not null,
  write_id     uuid        not null,
  hlc          app.hlc     not null,
  created_at   timestamptz not null default transaction_timestamp(),
  updated_at   timestamptz not null default transaction_timestamp(),
  deleted_at   timestamptz,
  supplier_id  uuid        not null,
  invoice_ref  text        not null check (length(btrim(invoice_ref)) between 1 and 80),
  invoice_date date        not null,
  due_date     date        not null,
  total_minor  app.money_minor not null check (total_minor > 0),
  location_id  uuid        not null,
  recorded_by  uuid        not null,
  note         text check (note is null or length(btrim(note)) between 1 and 500),
  constraint si_deleted_never check (deleted_at is null),
  constraint si_due check (due_date >= invoice_date),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_id) references app.supplier (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index supplier_invoice_uq on app.supplier_invoice (tenant_id, supplier_id, lower(invoice_ref));
comment on table app.supplier_invoice is
  'A supplier''s bill, matched to the goods receipts it charges for (0041). Clears goods-received-not-invoiced into trade payables.';

create table app.supplier_invoice_receipt (
  tenant_id           uuid        not null references platform.tenant (id),
  id                  uuid        not null,
  write_id            uuid        not null,
  hlc                 app.hlc     not null,
  created_at          timestamptz not null default transaction_timestamp(),
  updated_at          timestamptz not null default transaction_timestamp(),
  deleted_at          timestamptz,
  supplier_invoice_id uuid        not null,
  goods_receipt_id    uuid        not null,
  constraint sir_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_invoice_id) references app.supplier_invoice (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, goods_receipt_id) references app.goods_receipt (tenant_id, id)
);
-- A receipt is billed once.
create unique index supplier_invoice_receipt_uq on app.supplier_invoice_receipt (tenant_id, goods_receipt_id);

create table app.supplier_invoice_tax (
  tenant_id           uuid        not null references platform.tenant (id),
  id                  uuid        not null,
  write_id            uuid        not null,
  hlc                 app.hlc     not null,
  created_at          timestamptz not null default transaction_timestamp(),
  updated_at          timestamptz not null default transaction_timestamp(),
  deleted_at          timestamptz,
  supplier_invoice_id uuid        not null,
  tax_code            text        not null,
  tax_minor           app.money_minor not null check (tax_minor > 0),
  input_deductible    boolean     not null,
  constraint sit_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_invoice_id) references app.supplier_invoice (tenant_id, id) deferrable initially immediate
);
create unique index supplier_invoice_tax_uq on app.supplier_invoice_tax (tenant_id, supplier_invoice_id, tax_code);

-- ── Landed costs ───────────────────────────────────────────────────────────
create table app.landed_cost (
  tenant_id        uuid        not null references platform.tenant (id),
  id               uuid        not null,
  write_id         uuid        not null,
  hlc              app.hlc     not null,
  created_at       timestamptz not null default transaction_timestamp(),
  updated_at       timestamptz not null default transaction_timestamp(),
  deleted_at       timestamptz,
  goods_receipt_id uuid        not null,
  kind             text        not null check (kind in ('FREIGHT','DUTY','CLEARING','OTHER')),
  amount_minor     app.money_minor not null check (amount_minor > 0),
  payee            text check (payee is null or length(btrim(payee)) between 1 and 120),
  reference        text check (reference is null or length(btrim(reference)) between 1 and 80),
  incurred_on      date        not null,
  allocation       text        not null check (allocation in ('BY_VALUE')),
  recorded_by      uuid        not null,
  constraint lc_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, goods_receipt_id) references app.goods_receipt (tenant_id, id)
);
comment on table app.landed_cost is
  'Duty, clearing, freight or another cost of getting goods in, added to a goods receipt (0041). Split over its lines, by value.';

create table app.landed_cost_allocation (
  tenant_id             uuid        not null references platform.tenant (id),
  id                    uuid        not null,
  write_id              uuid        not null,
  hlc                   app.hlc     not null,
  created_at            timestamptz not null default transaction_timestamp(),
  updated_at            timestamptz not null default transaction_timestamp(),
  deleted_at            timestamptz,
  landed_cost_id        uuid        not null,
  goods_receipt_line_id uuid        not null,
  product_id            uuid        not null,
  location_id           uuid        not null,
  amount_minor          app.money_minor not null check (amount_minor >= 0),
  constraint lca_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, landed_cost_id) references app.landed_cost (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, goods_receipt_line_id) references app.goods_receipt_line (tenant_id, id),
  foreign key (tenant_id, product_id) references app.product (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index landed_cost_allocation_uq
  on app.landed_cost_allocation (tenant_id, landed_cost_id, goods_receipt_line_id);
create index landed_cost_allocation_cost_ix
  on app.landed_cost_allocation (tenant_id, location_id, product_id);

-- ── Opening balances ───────────────────────────────────────────────────────
create table app.opening_balance (
  tenant_id               uuid        not null references platform.tenant (id),
  id                      uuid        not null,
  write_id                uuid        not null,
  hlc                     app.hlc     not null,
  created_at              timestamptz not null default transaction_timestamp(),
  updated_at              timestamptz not null default transaction_timestamp(),
  deleted_at              timestamptz,
  as_at                   date        not null,
  stated_capital_minor    app.money_minor not null check (stated_capital_minor >= 0),
  -- Signed, natural direction: positive is accumulated profit.
  retained_earnings_minor bigint      not null,
  location_id             uuid        not null,
  recorded_by             uuid        not null,
  note                    text check (note is null or length(btrim(note)) between 1 and 500),
  constraint ob_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
-- Once per tenant: opening balances are opened once.
create unique index opening_balance_once on app.opening_balance (tenant_id);

create table app.opening_balance_line (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  opening_balance_id uuid        not null,
  -- STOCK: derived from the opening count, posted to INVENTORY by category.
  -- CASH:  derived from a cash account's stated opening balance.
  -- TYPED: a person typed it against a named account.
  -- The derived lines are SNAPSHOTTED here when the position is recorded, so
  -- what posts is exactly what the person saw and agreed balanced.
  kind               text        not null check (kind in ('STOCK','CASH','TYPED')),
  account_id         uuid,
  product_category_id uuid,
  location_id        uuid        not null,
  debit_minor        app.money_minor not null check (debit_minor >= 0),
  credit_minor       app.money_minor not null check (credit_minor >= 0),
  memo               text check (memo is null or length(btrim(memo)) between 1 and 200),
  constraint obl_deleted_never check (deleted_at is null),
  constraint obl_one_side check ((debit_minor = 0) <> (credit_minor = 0)),
  constraint obl_account check ((kind = 'STOCK') = (account_id is null)),
  constraint obl_category check (kind = 'STOCK' or product_category_id is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, opening_balance_id) references app.opening_balance (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, account_id) references app.gl_account (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
comment on table app.opening_balance_line is
  'One line of the opening position (0041): stock and cash derived and snapshotted, the rest typed (assets bought before launch, a loan).';

-- ── Chart approval ─────────────────────────────────────────────────────────
create table app.chart_approval (
  tenant_id       uuid        not null references platform.tenant (id),
  id              uuid        not null,
  write_id        uuid        not null,
  hlc             app.hlc     not null,
  created_at      timestamptz not null default transaction_timestamp(),
  updated_at      timestamptz not null default transaction_timestamp(),
  deleted_at      timestamptz,
  approved_by     uuid        not null,
  approver_name   text        not null check (length(btrim(approver_name)) between 1 and 120),
  qualification   text        not null check (length(btrim(qualification)) between 1 and 200),
  -- sha256 over the accounts and mappings as they stood; a later change to
  -- either makes the approval visibly stale rather than silently carried.
  fingerprint     text        not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  account_count   integer     not null check (account_count > 0),
  note            text check (note is null or length(btrim(note)) between 1 and 500),
  constraint cha_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate
);
create index chart_approval_latest_ix on app.chart_approval (tenant_id, created_at desc, id desc);
comment on table app.chart_approval is
  'The accountant''s approval of the chart of accounts and its mappings (CLAUDE.md §2.8), against a fingerprint of what they approved (0041).';

-- ----------------------------------------------------------------------------
-- RLS and append-only, for every table above.
-- ----------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'books_policy','payroll_payment','tax_settlement','tax_settlement_line','credit_loss_allowance_run',
    'supplier_invoice','supplier_invoice_receipt','supplier_invoice_tax',
    'landed_cost','landed_cost_allocation','opening_balance','opening_balance_line',
    'chart_approval'
  ] loop
    perform app.apply_tenant_rls('app.' || t);
    execute format('revoke update, delete on app.%I from app_user', t);
    execute format(
      'create trigger %I before update or delete on app.%I for each row execute function app.forbid_mutation()',
      t || '_append_only', t);
  end loop;
end $$;
