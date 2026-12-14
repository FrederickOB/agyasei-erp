-- ============================================================================
-- 0045 — direct receipts and late opening counts reach the ledger
-- ============================================================================
--
-- Two kinds of stock movement still had no journal consequence:
--
--   · A RECEIPT recorded straight on the stock ledger (inventory.recordMovement,
--     `stock.receive`) rather than as a goods receipt. It now posts
--     Dr INVENTORY / Cr GRNI where it arrived, and a supplier invoice may be
--     matched to it like any goods receipt, so GRNI clears —
--     `supplier_invoice_movement` below.
--
--   · An OPENING count the opening position did not include — typically one a
--     tablet recorded offline and synced after the books were opened. It now
--     posts Dr INVENTORY / Cr RETAINED_EARNINGS: a correction to the opening
--     position, not this period's profit.
--
-- To know EXACTLY which opening counts the position included, the position
-- now records them (`opening_balance_movement`). A count synced in a
-- transaction that raced the recording is therefore never mistaken for one
-- that was included. Positions recorded before this migration are
-- backfilled with the counts that existed when they were recorded — which
-- is what `derivedOpening` read.
-- ============================================================================

create table app.opening_balance_movement (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  opening_balance_id uuid        not null,
  stock_movement_id  uuid        not null,
  constraint obm_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, opening_balance_id) references app.opening_balance (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, stock_movement_id) references app.stock_movement (tenant_id, id)
);
-- A count is in the opening position once, or not at all.
create unique index opening_balance_movement_uq on app.opening_balance_movement (tenant_id, stock_movement_id);
comment on table app.opening_balance_movement is
  'The OPENING stock counts an opening position included (0045). Any other OPENING count posts on its own, as a correction.';

insert into app.opening_balance_movement
  (tenant_id, id, write_id, hlc, opening_balance_id, stock_movement_id)
select ob.tenant_id, md5(ob.id::text || ':' || m.id::text)::uuid, ob.write_id, ob.hlc, ob.id, m.id
  from app.opening_balance ob
  join app.stock_movement m on m.tenant_id = ob.tenant_id
 where m.source_kind = 'OPENING' and m.created_at <= ob.created_at;

create table app.supplier_invoice_movement (
  tenant_id           uuid        not null references platform.tenant (id),
  id                  uuid        not null,
  write_id            uuid        not null,
  hlc                 app.hlc     not null,
  created_at          timestamptz not null default transaction_timestamp(),
  updated_at          timestamptz not null default transaction_timestamp(),
  deleted_at          timestamptz,
  supplier_invoice_id uuid        not null,
  stock_movement_id   uuid        not null,
  constraint sim_deleted_never check (deleted_at is null),
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, supplier_invoice_id) references app.supplier_invoice (tenant_id, id) deferrable initially immediate,
  foreign key (tenant_id, stock_movement_id) references app.stock_movement (tenant_id, id)
);
-- A direct receipt is billed once.
create unique index supplier_invoice_movement_uq on app.supplier_invoice_movement (tenant_id, stock_movement_id);
comment on table app.supplier_invoice_movement is
  'A RECEIPT recorded straight on the stock ledger, matched to the supplier invoice that bills it (0045). Clears its GRNI.';

do $$
declare t text;
begin
  foreach t in array array['opening_balance_movement', 'supplier_invoice_movement'] loop
    perform app.apply_tenant_rls('app.' || t);
    execute format('revoke update, delete on app.%I from app_user', t);
    execute format(
      'create trigger %I before update or delete on app.%I for each row execute function app.forbid_mutation()',
      t || '_append_only', t);
  end loop;
end $$;
