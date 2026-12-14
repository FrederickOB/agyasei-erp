-- ============================================================================
-- 0042 — BOOKS, GROUP C: the inputs nothing else in the system can derive.
--
--   · supplier payments     — clear trade payables and accrued landed costs
--   · purchase returns      — a debit note for goods the yard already sent
--                             back (its RETURN_TO_SUPPLIER stock movements)
--   · fixed assets          — classes (the accountant's useful lives), the
--                             register, monthly depreciation, disposal
--   · loans                 — the loan, its repayment schedule, repayments
--   · equity                — capital introduced, dividends declared and paid
--   · manual journals       — what nothing else covers; never a control account
--   · inventory write-down  — the accountant's figure, held as a contra-asset
--   · income tax            — the accountant's figure for the year, and
--                             payments of it. NEVER a rate (CLAUDE.md §2.4/§2.5)
--
-- Every table is append-only. A correction is a new document, never an edit.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Permission
-- ----------------------------------------------------------------------------
insert into platform.permission
  (code, domain, description, is_sensitive, requires_fresh_authorization, bound_schema, offline_mode)
values
  ('books.journal.post', 'books',
   'Post manual journals, and record the accountant''s figures: the inventory write-down and the income-tax charge.',
   true, false, null, 'never')
on conflict (code) do nothing;

-- ----------------------------------------------------------------------------
-- Posting roles. Depreciation, loans, interest and corporate tax reuse the
-- roles 0016 already defined (DEPRECIATION, ACCUM_DEPRECIATION, LOAN_PAYABLE,
-- INTEREST_EXPENSE, TAX_EXPENSE, TAX_PAYABLE).
-- ----------------------------------------------------------------------------
insert into platform.posting_role_catalog
  (posting_role, description, required_account_type, required_control_kind, required_when_feature)
values
  ('FIXED_ASSET_COST', 'Property, plant and equipment at cost. An asset class may name its own account instead.', 'ASSET', null, 'FIXED_ASSETS'),
  ('ASSET_DISPOSAL_GAIN_LOSS', 'Gain (credit) or loss (debit) on disposing of a fixed asset.', 'INCOME', null, 'FIXED_ASSETS'),
  ('DIVIDENDS_PAYABLE', 'Dividends declared and not yet paid.', 'LIABILITY', null, null),
  ('INVENTORY_WRITE_DOWN', 'Write-down of stock to net realisable value. A contra-asset, credit balance.', 'ASSET', null, null),
  ('INVENTORY_WRITE_DOWN_EXPENSE', 'The charge for writing stock down to net realisable value.', 'EXPENSE', null, null)
on conflict (posting_role) do nothing;

-- ── Supplier payments ──────────────────────────────────────────────────────
create table app.supplier_payment (
  tenant_id    uuid        not null references platform.tenant (id),
  id           uuid        not null,
  write_id     uuid        not null,
  hlc          app.hlc     not null,
  created_at   timestamptz not null default transaction_timestamp(),
  updated_at   timestamptz not null default transaction_timestamp(),
  deleted_at   timestamptz,
  -- A supplier for invoices; a payee's name for landed costs (a haulier or a
  -- clearing agent is not always a supplier on file).
  supplier_id  uuid,
  payee        text check (payee is null or length(btrim(payee)) between 1 and 120),
  paid_on      date        not null,
  paid_from    text        not null check (paid_from in ('BANK','MOBILE_MONEY','CASH')),
  reference    text        not null check (length(btrim(reference)) between 1 and 80),
  amount_minor app.money_minor not null check (amount_minor > 0),
  location_id  uuid        not null,
  recorded_by  uuid        not null,
  constraint sp_deleted_never check (deleted_at is null),
  constraint sp_who check (supplier_id is not null or payee is not null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_id) references app.supplier (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
comment on table app.supplier_payment is
  'Money paid to a supplier or a payee (0042), allocated to invoices and landed costs. Never an unallocated balance.';

create table app.supplier_payment_allocation (
  tenant_id           uuid        not null references platform.tenant (id),
  id                  uuid        not null,
  write_id            uuid        not null,
  hlc                 app.hlc     not null,
  created_at          timestamptz not null default transaction_timestamp(),
  updated_at          timestamptz not null default transaction_timestamp(),
  deleted_at          timestamptz,
  supplier_payment_id uuid        not null,
  supplier_invoice_id uuid,
  landed_cost_id      uuid,
  -- Where the obligation was raised: the payment clears it THERE.
  location_id         uuid        not null,
  amount_minor        app.money_minor not null check (amount_minor > 0),
  constraint spa_deleted_never check (deleted_at is null),
  constraint spa_one_target check ((supplier_invoice_id is null) <> (landed_cost_id is null)),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_payment_id) references app.supplier_payment (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_invoice_id) references app.supplier_invoice (tenant_id, id),
  foreign key (tenant_id, landed_cost_id) references app.landed_cost (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create index spa_invoice_ix on app.supplier_payment_allocation (tenant_id, supplier_invoice_id);
create index spa_landed_ix on app.supplier_payment_allocation (tenant_id, landed_cost_id);

-- ── Purchase returns (debit notes) ─────────────────────────────────────────
create table app.purchase_return (
  tenant_id           uuid        not null references platform.tenant (id),
  id                  uuid        not null,
  write_id            uuid        not null,
  hlc                 app.hlc     not null,
  created_at          timestamptz not null default transaction_timestamp(),
  updated_at          timestamptz not null default transaction_timestamp(),
  deleted_at          timestamptz,
  supplier_id         uuid        not null,
  -- The invoice the credit is taken against: it reduces what is still owed on it.
  supplier_invoice_id uuid        not null,
  note_ref            text        not null check (length(btrim(note_ref)) between 1 and 80),
  return_date         date        not null,
  -- What the supplier credits, tax included.
  total_minor         app.money_minor not null check (total_minor > 0),
  -- The yard the goods left from: every movement on the note is there.
  location_id         uuid        not null,
  recorded_by         uuid        not null,
  note                text check (note is null or length(btrim(note)) between 1 and 500),
  constraint pr_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_id) references app.supplier (tenant_id, id),
  foreign key (tenant_id, supplier_invoice_id) references app.supplier_invoice (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index purchase_return_uq on app.purchase_return (tenant_id, supplier_id, lower(note_ref));
comment on table app.purchase_return is
  'A debit note for goods sent back (0042). Pre-filled from RETURN_TO_SUPPLIER stock movements the yard recorded; the books never move stock.';

create table app.purchase_return_movement (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  purchase_return_id uuid        not null,
  stock_movement_id  uuid        not null,
  constraint prm_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, purchase_return_id) references app.purchase_return (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, stock_movement_id) references app.stock_movement (tenant_id, id)
);
-- A movement is credited once.
create unique index purchase_return_movement_uq on app.purchase_return_movement (tenant_id, stock_movement_id);

create table app.purchase_return_tax (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  purchase_return_id uuid        not null,
  tax_code           text        not null,
  tax_minor          app.money_minor not null check (tax_minor > 0),
  input_deductible   boolean     not null,
  constraint prt_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, purchase_return_id) references app.purchase_return (tenant_id, id) deferrable initially immediate
);
create unique index purchase_return_tax_uq on app.purchase_return_tax (tenant_id, purchase_return_id, tax_code);

-- ── Fixed assets ───────────────────────────────────────────────────────────
-- A class is the accountant's: its accounts and its useful life. Created
-- once; a change of policy is a new class, so no asset's life moves under it.
create table app.fixed_asset_class (
  tenant_id                   uuid        not null references platform.tenant (id),
  id                          uuid        not null,
  write_id                    uuid        not null,
  hlc                         app.hlc     not null,
  created_at                  timestamptz not null default transaction_timestamp(),
  updated_at                  timestamptz not null default transaction_timestamp(),
  deleted_at                  timestamptz,
  code                        text        not null check (length(btrim(code)) between 1 and 40),
  name                        text        not null check (length(btrim(name)) between 1 and 120),
  cost_account_id             uuid        not null,
  accumulated_account_id      uuid        not null,
  expense_account_id          uuid        not null,
  useful_life_months          smallint    not null check (useful_life_months between 1 and 1200),
  set_by                      uuid        not null,
  constraint fac_deleted_never check (deleted_at is null),
  constraint fac_distinct check (cost_account_id <> accumulated_account_id),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, cost_account_id) references app.gl_account (tenant_id, id),
  foreign key (tenant_id, accumulated_account_id) references app.gl_account (tenant_id, id),
  foreign key (tenant_id, expense_account_id) references app.gl_account (tenant_id, id)
);
create unique index fixed_asset_class_uq on app.fixed_asset_class (tenant_id, lower(code));

create table app.fixed_asset (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  class_id           uuid        not null,
  tag                text        not null check (length(btrim(tag)) between 1 and 40),
  name               text        not null check (length(btrim(name)) between 1 and 120),
  location_id        uuid        not null,
  acquired_on        date        not null,
  -- Depreciation starts the month after this date.
  available_on       date        not null,
  cost_minor         app.money_minor not null check (cost_minor > 0),
  residual_minor     app.money_minor not null check (residual_minor >= 0),
  -- Copied from the class when registered: the class may be superseded.
  useful_life_months smallint    not null check (useful_life_months between 1 and 1200),
  -- How it was paid for. OPENING: already on the opening position; no entry.
  acquired_via       text        not null check (acquired_via in ('BANK','MOBILE_MONEY','CASH','OPENING')),
  -- An asset on the opening position arrives with depreciation already
  -- charged before the books began (it is inside the opening accumulated
  -- depreciation). Runs charge only what is due beyond it.
  opening_accumulated_minor app.money_minor not null default 0 check (opening_accumulated_minor >= 0),
  paying_location_id uuid        not null,
  reference          text check (reference is null or length(btrim(reference)) between 1 and 80),
  recorded_by        uuid        not null,
  constraint fa_deleted_never check (deleted_at is null),
  constraint fa_residual check (residual_minor < cost_minor),
  constraint fa_available check (available_on >= acquired_on),
  constraint fa_opening check (acquired_via = 'OPENING' or opening_accumulated_minor = 0),
  constraint fa_opening_within check (opening_accumulated_minor <= cost_minor - residual_minor),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, class_id) references app.fixed_asset_class (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id),
  foreign key (tenant_id, paying_location_id) references app.location (tenant_id, id)
);
create unique index fixed_asset_tag_uq on app.fixed_asset (tenant_id, lower(tag));

create table app.depreciation_run (
  tenant_id    uuid        not null references platform.tenant (id),
  id           uuid        not null,
  write_id     uuid        not null,
  hlc          app.hlc     not null,
  created_at   timestamptz not null default transaction_timestamp(),
  updated_at   timestamptz not null default transaction_timestamp(),
  deleted_at   timestamptz,
  -- Always a month end: depreciation is charged in whole months.
  through_date date        not null,
  total_minor  app.money_minor not null check (total_minor > 0),
  location_id  uuid        not null,
  recorded_by  uuid        not null,
  constraint dr_deleted_never check (deleted_at is null),
  constraint dr_month_end check (extract(day from through_date + 1) = 1),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index depreciation_run_uq on app.depreciation_run (tenant_id, through_date);

create table app.depreciation_line (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  depreciation_run_id uuid       not null,
  fixed_asset_id     uuid        not null,
  amount_minor       app.money_minor not null check (amount_minor > 0),
  constraint dl_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, depreciation_run_id) references app.depreciation_run (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, fixed_asset_id) references app.fixed_asset (tenant_id, id)
);
create unique index depreciation_line_uq on app.depreciation_line (tenant_id, depreciation_run_id, fixed_asset_id);
create index depreciation_line_asset_ix on app.depreciation_line (tenant_id, fixed_asset_id);

create table app.fixed_asset_disposal (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  fixed_asset_id     uuid        not null,
  disposed_on        date        not null,
  proceeds_minor     app.money_minor not null check (proceeds_minor >= 0),
  received_into      text check (received_into in ('BANK','MOBILE_MONEY','CASH')),
  receiving_location_id uuid     not null,
  -- Snapshots, so the entry posts what the person was shown.
  accumulated_minor  app.money_minor not null check (accumulated_minor >= 0),
  reference          text check (reference is null or length(btrim(reference)) between 1 and 80),
  recorded_by        uuid        not null,
  constraint fad_deleted_never check (deleted_at is null),
  constraint fad_proceeds check ((proceeds_minor = 0) = (received_into is null)),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, fixed_asset_id) references app.fixed_asset (tenant_id, id),
  foreign key (tenant_id, receiving_location_id) references app.location (tenant_id, id)
);
create unique index fixed_asset_disposal_uq on app.fixed_asset_disposal (tenant_id, fixed_asset_id);

-- ── Loans ──────────────────────────────────────────────────────────────────
create table app.loan (
  tenant_id       uuid        not null references platform.tenant (id),
  id              uuid        not null,
  write_id        uuid        not null,
  hlc             app.hlc     not null,
  created_at      timestamptz not null default transaction_timestamp(),
  updated_at      timestamptz not null default transaction_timestamp(),
  deleted_at      timestamptz,
  lender          text        not null check (length(btrim(lender)) between 1 and 120),
  reference       text        not null check (length(btrim(reference)) between 1 and 80),
  principal_minor app.money_minor not null check (principal_minor > 0),
  received_on     date        not null,
  -- OPENING: the loan is already on the opening position; no entry.
  received_into   text        not null check (received_into in ('BANK','MOBILE_MONEY','CASH','OPENING')),
  location_id     uuid        not null,
  recorded_by     uuid        not null,
  note            text check (note is null or length(btrim(note)) between 1 and 500),
  constraint loan_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index loan_ref_uq on app.loan (tenant_id, lower(lender), lower(reference));

create table app.loan_schedule_line (
  tenant_id       uuid        not null references platform.tenant (id),
  id              uuid        not null,
  write_id        uuid        not null,
  hlc             app.hlc     not null,
  created_at      timestamptz not null default transaction_timestamp(),
  updated_at      timestamptz not null default transaction_timestamp(),
  deleted_at      timestamptz,
  loan_id         uuid        not null,
  due_on          date        not null,
  principal_minor app.money_minor not null check (principal_minor >= 0),
  interest_minor  app.money_minor not null check (interest_minor >= 0),
  constraint lsl_deleted_never check (deleted_at is null),
  constraint lsl_something check (principal_minor + interest_minor > 0),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, loan_id) references app.loan (tenant_id, id) deferrable initially immediate
);
create unique index loan_schedule_line_uq on app.loan_schedule_line (tenant_id, loan_id, due_on);

create table app.loan_repayment (
  tenant_id       uuid        not null references platform.tenant (id),
  id              uuid        not null,
  write_id        uuid        not null,
  hlc             app.hlc     not null,
  created_at      timestamptz not null default transaction_timestamp(),
  updated_at      timestamptz not null default transaction_timestamp(),
  deleted_at      timestamptz,
  loan_id         uuid        not null,
  paid_on         date        not null,
  principal_minor app.money_minor not null check (principal_minor >= 0),
  interest_minor  app.money_minor not null check (interest_minor >= 0),
  paid_from       text        not null check (paid_from in ('BANK','MOBILE_MONEY','CASH')),
  reference       text        not null check (length(btrim(reference)) between 1 and 80),
  location_id     uuid        not null,
  recorded_by     uuid        not null,
  constraint lr_deleted_never check (deleted_at is null),
  constraint lr_something check (principal_minor + interest_minor > 0),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, loan_id) references app.loan (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create index loan_repayment_loan_ix on app.loan_repayment (tenant_id, loan_id, paid_on);

-- ── Equity events ──────────────────────────────────────────────────────────
create table app.equity_event (
  tenant_id    uuid        not null references platform.tenant (id),
  id           uuid        not null,
  write_id     uuid        not null,
  hlc          app.hlc     not null,
  created_at   timestamptz not null default transaction_timestamp(),
  updated_at   timestamptz not null default transaction_timestamp(),
  deleted_at   timestamptz,
  kind         text        not null check (kind in ('CAPITAL_INTRODUCED','DIVIDEND_DECLARED','DIVIDEND_PAID')),
  occurred_on  date        not null,
  amount_minor app.money_minor not null check (amount_minor > 0),
  -- Where money moved. A declaration moves none.
  paid_from    text check (paid_from in ('BANK','MOBILE_MONEY','CASH')),
  -- The board resolution, the share allotment, the bank reference.
  reference    text        not null check (length(btrim(reference)) between 1 and 80),
  location_id  uuid        not null,
  recorded_by  uuid        not null,
  note         text check (note is null or length(btrim(note)) between 1 and 500),
  constraint ee_deleted_never check (deleted_at is null),
  constraint ee_money check ((kind = 'DIVIDEND_DECLARED') = (paid_from is null)),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);

-- ── Manual journals ────────────────────────────────────────────────────────
create table app.manual_journal (
  tenant_id    uuid        not null references platform.tenant (id),
  id           uuid        not null,
  write_id     uuid        not null,
  hlc          app.hlc     not null,
  created_at   timestamptz not null default transaction_timestamp(),
  updated_at   timestamptz not null default transaction_timestamp(),
  deleted_at   timestamptz,
  journal_date date        not null,
  reference    text        not null check (length(btrim(reference)) between 1 and 80),
  -- Why: a manual journal with no reason is the one an auditor asks about.
  reason       text        not null check (length(btrim(reason)) between 1 and 500),
  recorded_by  uuid        not null,
  constraint mj_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate
);

create table app.manual_journal_line (
  tenant_id         uuid        not null references platform.tenant (id),
  id                uuid        not null,
  write_id          uuid        not null,
  hlc               app.hlc     not null,
  created_at        timestamptz not null default transaction_timestamp(),
  updated_at        timestamptz not null default transaction_timestamp(),
  deleted_at        timestamptz,
  manual_journal_id uuid        not null,
  line_no           smallint    not null check (line_no >= 1),
  account_id        uuid        not null,
  location_id       uuid        not null,
  debit_minor       app.money_minor not null check (debit_minor >= 0),
  credit_minor      app.money_minor not null check (credit_minor >= 0),
  memo              text check (memo is null or length(btrim(memo)) between 1 and 200),
  constraint mjl_deleted_never check (deleted_at is null),
  constraint mjl_one_side check ((debit_minor = 0) <> (credit_minor = 0)),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, manual_journal_id) references app.manual_journal (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, account_id) references app.gl_account (tenant_id, id),
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index manual_journal_line_uq on app.manual_journal_line (tenant_id, manual_journal_id, line_no);

-- ── Inventory write-down to net realisable value ───────────────────────────
-- The accountant states the write-down REQUIRED at a location as at a date;
-- the entry is the change from what was held, as the allowance is (0041).
create table app.inventory_write_down (
  tenant_id      uuid        not null references platform.tenant (id),
  id             uuid        not null,
  write_id       uuid        not null,
  hlc            app.hlc     not null,
  created_at     timestamptz not null default transaction_timestamp(),
  updated_at     timestamptz not null default transaction_timestamp(),
  deleted_at     timestamptz,
  as_at          date        not null,
  location_id    uuid        not null,
  required_minor app.money_minor not null check (required_minor >= 0),
  previous_minor app.money_minor not null check (previous_minor >= 0),
  delta_minor    app.money_minor not null check (delta_minor <> 0),
  reason         text        not null check (length(btrim(reason)) between 1 and 500),
  recorded_by    uuid        not null,
  constraint iwd_deleted_never check (deleted_at is null),
  constraint iwd_delta check (delta_minor = required_minor - previous_minor),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index inventory_write_down_uq on app.inventory_write_down (tenant_id, location_id, as_at);

-- ── Income tax — the accountant's figure, never a rate ─────────────────────
create table app.income_tax_provision (
  tenant_id            uuid        not null references platform.tenant (id),
  id                   uuid        not null,
  write_id             uuid        not null,
  hlc                  app.hlc     not null,
  created_at           timestamptz not null default transaction_timestamp(),
  updated_at           timestamptz not null default transaction_timestamp(),
  deleted_at           timestamptz,
  fy_code              text        not null,
  as_at                date        not null,
  -- The year's tax charge to date, as the accountant computed it.
  charge_to_date_minor app.money_minor not null check (charge_to_date_minor >= 0),
  previous_minor       app.money_minor not null check (previous_minor >= 0),
  delta_minor          app.money_minor not null check (delta_minor <> 0),
  basis                text        not null check (length(btrim(basis)) between 1 and 500),
  location_id          uuid        not null,
  recorded_by          uuid        not null,
  constraint itp_deleted_never check (deleted_at is null),
  constraint itp_delta check (delta_minor = charge_to_date_minor - previous_minor),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);
create unique index income_tax_provision_uq on app.income_tax_provision (tenant_id, fy_code, as_at);

create table app.income_tax_payment (
  tenant_id    uuid        not null references platform.tenant (id),
  id           uuid        not null,
  write_id     uuid        not null,
  hlc          app.hlc     not null,
  created_at   timestamptz not null default transaction_timestamp(),
  updated_at   timestamptz not null default transaction_timestamp(),
  deleted_at   timestamptz,
  fy_code      text        not null,
  paid_on      date        not null,
  amount_minor app.money_minor not null check (amount_minor > 0),
  paid_from    text        not null check (paid_from in ('BANK','MOBILE_MONEY','CASH')),
  reference    text        not null check (length(btrim(reference)) between 1 and 80),
  location_id  uuid        not null,
  recorded_by  uuid        not null,
  constraint itpay_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, location_id) references app.location (tenant_id, id)
);

-- ----------------------------------------------------------------------------
-- RLS and append-only, for every table above.
-- ----------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'supplier_payment','supplier_payment_allocation',
    'purchase_return','purchase_return_movement','purchase_return_tax',
    'fixed_asset_class','fixed_asset','depreciation_run','depreciation_line','fixed_asset_disposal',
    'loan','loan_schedule_line','loan_repayment',
    'equity_event','manual_journal','manual_journal_line',
    'inventory_write_down','income_tax_provision','income_tax_payment'
  ] loop
    perform app.apply_tenant_rls('app.' || t);
    execute format('revoke update, delete on app.%I from app_user', t);
    execute format(
      'create trigger %I before update or delete on app.%I for each row execute function app.forbid_mutation()',
      t || '_append_only', t);
  end loop;
end $$;
