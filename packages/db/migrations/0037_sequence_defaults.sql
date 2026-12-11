-- ============================================================================
-- 0037 — A tenant's default numbering format, for locations it adds later
-- (docs/proposals/onboarding-iam-operator.md §3.4, PR D).
--
-- WHY A TABLE
-- 0006 gave every selling location its own app.sequence_counter row and,
-- deliberately, NO platform default: a location with no counter cannot
-- allocate a receipt block, and the POS refuses rather than inventing a
-- format. That stays true. What was missing is where a NEW location's counter
-- comes from. Until now every counter was seeded by tenant #1's template in the
-- same pass that created tenant #1's 25 outlets, so the question never came up.
-- With `admin.locations.create`, a tenant adds a branch on any day of the year,
-- and a tenant on the generic template has no outlet at all when its template
-- is applied.
--
-- So the format becomes a TENANT ROW, one per sequence key: written once by a
-- template (seed data, ADR-0006) and edited by the tenant after that. Creating
-- a selling location copies it into that location's own counter. Nothing here
-- is a platform default: a tenant with no row for a key gets no counter for
-- that key, exactly as before, and the setup checklist says so.
--
-- Server-only. Devices never read it: they allocate blocks from the counter,
-- which is unchanged.
-- ============================================================================

create table app.sequence_default (
  tenant_id     uuid        not null references platform.tenant (id),
  id            uuid        not null,
  write_id      uuid        not null,
  hlc           app.hlc     not null,
  created_at    timestamptz not null default transaction_timestamp(),
  updated_at    timestamptz not null default transaction_timestamp(),
  deleted_at    timestamptz,
  -- Same vocabulary and checks as app.sequence_counter (0006).
  sequence_key  text        not null check (sequence_key ~ '^[A-Z][A-Z0-9_]{0,31}$'),
  block_size    integer     not null check (block_size between 1 and 1000000),
  number_format text        not null check (length(number_format) between 1 and 120),
  number_prefix text        not null check (number_prefix ~ '^[A-Z0-9]{1,8}$'),
  -- Template provenance (0003 header): advisory only. NO business logic may
  -- ever read origin_ref (CLAUDE.md §2.9).
  origin_template_id text,
  origin_ref         text,
  primary key (tenant_id, id),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id)
    deferrable initially immediate
);
create unique index sequence_default_uq
  on app.sequence_default (tenant_id, sequence_key)
  where deleted_at is null;
create unique index sequence_default_origin_uq
  on app.sequence_default (tenant_id, origin_template_id, origin_ref)
  where origin_ref is not null;
select app.apply_tenant_rls('app.sequence_default');

comment on table app.sequence_default is
  'A tenant''s numbering format per sequence key, copied into a new selling '
  'location''s app.sequence_counter (0037). Tenant data seeded by a template; '
  'never a platform default.';
