-- ============================================================================
-- 0038 — Adding a location adds its closure rows; it no longer rebuilds the
-- tenant's whole closure (onboarding proposal §3.4, PR D).
--
-- WHY
-- 0005's statement trigger rebuilt a tenant's closure on EVERY insert into
-- app.location: delete every closure row, then insert them all again. That
-- was cheap while locations were only ever inserted at onboarding, before any
-- device existed. `admin.locations.create` (PR D) adds a branch to a LIVE
-- tenant, and there the rebuild is expensive out of all proportion: 0013's
-- credit_sync_scope_on_location_closure is a ROW-level trigger, and each of
-- the ~2 × (closure size) rows the rebuild deletes and re-inserts recomputes
-- the credit projections, whose own statement triggers recompute the device
-- projections (0024). Measured in the test database: one branch added to
-- tenant #1's 57-node tree with three devices enrolled took about a minute.
--
-- WHAT CHANGES
-- INSERT only. A new node's closure rows are exactly (each of its ancestors,
-- itself) — found by walking UP app.location.parent_id from the new node —
-- and no existing row changes, because adding a leaf cannot alter any other
-- node's ancestry. So the insert path now inserts just those rows. Nodes
-- inserted together in one statement (a branch and its transit node, or the
-- template's whole tree) are handled by the same walk, since it reads
-- app.location, which already holds the whole statement's rows.
--
-- UPDATE rebuilds only when a node MOVED or was soft-deleted (parent_id or
-- deleted_at changed): a rename, a recode or a deactivation
-- (`admin.locations.update` / `deactivate`) alters nobody's ancestry. DELETE
-- keeps the full rebuild. Closure rows keep the write_id/hlc of the write
-- that created their descendant, as they always did between rebuilds.
--
-- The rows are identical to the rebuild's — same deterministic id
-- (app.location_closure_id), same depth, write_id/hlc from the descendant —
-- so a later rebuild reproduces them exactly. A test pins that equivalence.
-- ============================================================================

create or replace function app.location_closure_sync() returns trigger
language plpgsql as $$
declare
  t uuid;
begin
  if tg_op = 'INSERT' then
    insert into app.location_closure
      (tenant_id, id, write_id, hlc, ancestor_id, descendant_id, depth)
    with recursive up as (
      select n.tenant_id, n.id as descendant_id, n.id as ancestor_id, n.parent_id as next_id,
             0 as depth, n.write_id, n.hlc
        from new_location n
       where n.deleted_at is null
      union all
      select u.tenant_id, u.descendant_id, p.id, p.parent_id, u.depth + 1, u.write_id, u.hlc
        from up u
        join app.location p
          on p.tenant_id = u.tenant_id and p.id = u.next_id and p.deleted_at is null
    )
    select tenant_id,
           app.location_closure_id(tenant_id, ancestor_id, descendant_id),
           write_id, hlc, ancestor_id, descendant_id, depth
      from up
    on conflict do nothing;
  elsif tg_op = 'UPDATE' then
    for t in select distinct n.tenant_id
               from new_location n
               join old_location o on o.tenant_id = n.tenant_id and o.id = n.id
              where n.parent_id is distinct from o.parent_id
                 or n.deleted_at is distinct from o.deleted_at loop
      perform app.rebuild_location_closure(t);
    end loop;
  else
    for t in select distinct tenant_id from old_location loop
      perform app.rebuild_location_closure(t);
    end loop;
  end if;
  return null;
end
$$;
