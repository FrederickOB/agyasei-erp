-- ============================================================================
-- 0036 — Account invites, and the operator plane's own tables
-- (docs/proposals/onboarding-iam-operator.md §2, PR C).
--
-- 1. app.account_invite — ONE table for the owner's onboarding link and for
--    staff set-up links. The token is 32 random bytes; only its SHA-256 is
--    stored, exactly like an enrolment code (0023). Lives at most 72 hours.
--
--      tenant_owner  issued by the operator when a tenant is provisioned. It
--                    enrols the tenant's FIRST device and nothing else: the
--                    owner's password and second factor are set on the IdP's
--                    hosted page (D1 = B), never here.
--      staff         issued by a tenant administrator for a person with no
--                    email. Accepting it asks the IdP for a one-time set-up
--                    link for that person's tenant-local identity.
--
--    THE ONE-TIME INVARIANT, in the database as well as the API: an owner
--    invite exists only while the tenant has no device. A BEFORE INSERT
--    trigger refuses one when any device exists, and an AFTER INSERT trigger
--    on app.device retires any owner invite still live the moment a first
--    device enrols by any route (bootstrapFirstAdmin included, D2).
--
-- 2. platform.account_invite_route — hash → (tenant, invite), for the person
--    opening /onboard or /invite who has no tenant yet. A copy of
--    enrolment_code_route: tenant-keyed, RLS forced, app_user holds nothing,
--    reached only through two SECURITY DEFINER functions.
--
-- 3. The operator plane can WRITE the tenant registry without BYPASSRLS.
--    0027 said the operator credential "MUST carry BYPASSRLS"; roles.sql
--    creates erp_operator NOBYPASSRLS and refuses to run if it is not. The
--    least-privilege answer wins: an operator statement acts on ONE tenant's
--    registry row at a time, with that tenant's id in the GUC, so the
--    canonical predicate admits exactly that row — for writes as well as
--    reads now. app_user still holds no write privilege on either table.
--    Listing every tenant goes through platform.tenant_ops_summary() below.
--
-- 4. platform.tenant gains what provisioning needs: the template it was
--    born from, a suspension reason, and the provisioning checkpoints.
--
-- 5. platform.operator_audit — append-only record of every operator act.
--    OPERATOR-ONLY (0029's class): the tenant it is about is
--    `subject_tenant_id`, because in this schema `tenant_id` means "owned
--    by, and RLS-forced on".
--
-- 6. platform.tenant_ops_summary() — counts and timestamps per tenant for
--    the operator's directory. No business data: no names of people, no
--    figures, no stock. §2.8 governs reading a tenant's data; this reads none.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. app.account_invite
-- ----------------------------------------------------------------------------
create table app.account_invite (
  tenant_id          uuid        not null references platform.tenant (id),
  id                 uuid        not null,
  write_id           uuid        not null,
  hlc                app.hlc     not null,
  created_at         timestamptz not null default transaction_timestamp(),
  updated_at         timestamptz not null default transaction_timestamp(),
  deleted_at         timestamptz,
  token_hash         bytea       not null check (length(token_hash) = 32),
  purpose            text        not null check (purpose in ('tenant_owner', 'staff')),
  user_id            uuid        not null,
  -- tenant_owner only: the first device this link may enrol (02 §2.7).
  -- NULL location = the head-office laptop that syncs nothing (02 §2.5).
  device_label       text        check (device_label is null or length(device_label) between 1 and 80),
  device_form_factor text        check (device_form_factor in ('tablet', 'phone', 'laptop')),
  device_location_id uuid,
  issued_by_kind     text        not null check (issued_by_kind in ('operator', 'user')),
  -- The operator's `issuer|sub`, or the issuing administrator's user id.
  issued_by_ref      text        not null check (length(issued_by_ref) between 1 and 600),
  expires_at         timestamptz not null,
  consumed_at        timestamptz,
  outcome            text        check (outcome in ('redeemed', 'cancelled', 'superseded')),
  -- The device a redeemed owner invite enrolled.
  device_id          uuid,
  primary key (tenant_id, id),
  constraint account_invite_owner_has_device check (
    purpose <> 'tenant_owner' or (device_label is not null and device_form_factor is not null)),
  constraint account_invite_staff_has_no_device check (
    purpose <> 'staff' or (device_label is null and device_form_factor is null and device_location_id is null)),
  constraint account_invite_ttl check (
    expires_at > created_at and expires_at <= created_at + interval '72 hours'),
  constraint account_invite_outcome_pairs check ((consumed_at is null) = (outcome is null)),
  constraint account_invite_device_pairs check (
    (device_id is not null) = (purpose = 'tenant_owner' and outcome is not distinct from 'redeemed')),
  constraint account_invite_never_deleted check (deleted_at is null),
  foreign key (tenant_id, write_id) references app.write_log (tenant_id, id)
    deferrable initially immediate,
  foreign key (tenant_id, user_id) references app.user_account (tenant_id, id)
    deferrable initially immediate,
  foreign key (tenant_id, device_location_id) references app.location (tenant_id, id)
    deferrable initially immediate
);
create unique index account_invite_hash_uq
  on app.account_invite (tenant_id, token_hash);
-- One live owner link at a time.
create unique index account_invite_live_owner_uq
  on app.account_invite (tenant_id) where purpose = 'tenant_owner' and consumed_at is null;
-- One live staff link per person at a time.
create unique index account_invite_live_staff_uq
  on app.account_invite (tenant_id, user_id) where purpose = 'staff' and consumed_at is null;
select app.apply_tenant_rls('app.account_invite');

comment on table app.account_invite is
  'One-time onboarding (tenant_owner) and staff set-up (staff) links. Only SHA-256 of the token is stored; lives ≤ 72 h. An owner invite exists only while the tenant has no device (triggers below).';

-- An owner invite may only be ISSUED while the tenant has no device. Runs as
-- the writer (app_user, inside the tenant's own context), so it sees exactly
-- this tenant's devices.
create function app.account_invite_owner_guard() returns trigger
language plpgsql as $$
begin
  if new.purpose = 'tenant_owner'
     and exists (select 1 from app.device d where d.tenant_id = new.tenant_id) then
    raise exception 'account_invite: this business already has an enrolled device; an onboarding link can no longer be issued'
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger account_invite_owner_guard
  before insert on app.account_invite
  for each row execute function app.account_invite_owner_guard();

-- The moment ANY first device enrols — by the onboarding link, or by a code
-- from bootstrapFirstAdmin (the D2 fallback) — a still-live owner link dies.
-- The redemption path marks its own invite 'redeemed' BEFORE inserting the
-- device, so this finds nothing to do there.
create function app.device_retires_owner_invite() returns trigger
language plpgsql as $$
begin
  update app.account_invite
     set consumed_at = transaction_timestamp(), outcome = 'superseded',
         updated_at = transaction_timestamp()
   where tenant_id = new.tenant_id and purpose = 'tenant_owner' and consumed_at is null;
  return null;
end
$$;
create trigger device_retires_owner_invite
  after insert on app.device
  for each row execute function app.device_retires_owner_invite();


-- ----------------------------------------------------------------------------
-- 2. platform.account_invite_route — the pre-tenant lookup
-- ----------------------------------------------------------------------------
create table platform.account_invite_route (
  token_hash bytea       primary key check (length(token_hash) = 32),
  tenant_id  uuid        not null references platform.tenant (id),
  invite_id  uuid        not null,
  created_at timestamptz not null default transaction_timestamp()
);
revoke all on platform.account_invite_route from app_user;
alter table platform.account_invite_route enable row level security;
alter table platform.account_invite_route force row level security;
create policy tenant_isolation on platform.account_invite_route
  using (tenant_id = app.current_tenant())
  with check (tenant_id = app.current_tenant());

comment on table platform.account_invite_route is
  'Pre-tenant route: SHA-256(invite token) → (tenant, invite row). No direct app_user privilege; reached only via platform.publish_account_invite() / resolve_account_invite().';

-- Publish the route for an invite the CURRENT tenant just issued. The tenant
-- is the GUC — never a parameter.
create function platform.publish_account_invite(p_token_hash bytea, p_invite_id uuid)
returns void
language plpgsql security definer
set search_path = pg_catalog, platform, app
as $$
declare
  v_tenant uuid := app.current_tenant();
begin
  if v_tenant is null then
    raise exception 'publish_account_invite: no tenant context';
  end if;
  if not exists (select 1 from app.account_invite i
                  where i.tenant_id = v_tenant and i.id = p_invite_id
                    and i.token_hash = p_token_hash and i.consumed_at is null) then
    raise exception 'publish_account_invite: no live invite % in the current tenant', p_invite_id;
  end if;
  insert into platform.account_invite_route (token_hash, tenant_id, invite_id)
  values (p_token_hash, v_tenant, p_invite_id);
end
$$;

-- Resolve a token hash to its tenant and invite. Routes only — whether the
-- invite is live, expired or used is decided by the caller under the
-- resolved tenant's RLS. Unlike an enrolment code this does not burn on
-- lookup: /onboard shows the company name before the person commits, and the
-- token is 256 bits, so there is nothing to guess.
create function platform.resolve_account_invite(p_token_hash bytea)
returns table (tenant_id uuid, invite_id uuid)
language sql stable security definer
set search_path = pg_catalog, platform
as $$
  select r.tenant_id, r.invite_id from platform.account_invite_route r where r.token_hash = p_token_hash
$$;

revoke all on function platform.publish_account_invite(bytea, uuid) from public;
revoke all on function platform.resolve_account_invite(bytea) from public;
grant execute on function platform.publish_account_invite(bytea, uuid) to app_user;
grant execute on function platform.resolve_account_invite(bytea) to app_user;


-- ----------------------------------------------------------------------------
-- 3. The registry is writable by the operator plane under the canonical
--    predicate (see the header). app_user keeps SELECT on its own row only.
-- ----------------------------------------------------------------------------
drop policy tenant_self on platform.tenant;
create policy tenant_self on platform.tenant
  using (id = app.current_tenant())
  with check (id = app.current_tenant());

drop policy tenant_isolation on platform.tenant_database;
create policy tenant_isolation on platform.tenant_database
  using (tenant_id = app.current_tenant())
  with check (tenant_id = app.current_tenant());

-- Unchanged, restated: the application role writes neither.
revoke insert, update, delete, truncate, references, trigger on platform.tenant from app_user;
revoke all on platform.tenant_database from app_user;

comment on table platform.tenant is
  'Tenant registry. TENANT-IDENTIFYING: RLS forced; app_user reads only its own row. The operator plane (erp_operator, NOBYPASSRLS) acts on one row at a time with that tenant in the GUC (0036), and lists tenants only through platform.tenant_ops_summary().';


-- ----------------------------------------------------------------------------
-- 4. What provisioning records on the registry row
-- ----------------------------------------------------------------------------
alter table platform.tenant
  add column template_id        text check (template_id is null or template_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  add column suspend_reason     text check (suspend_reason is null or length(suspend_reason) between 1 and 500),
  -- The provisioning saga's checkpoints (apps/api/src/operator/provision.ts).
  -- Ids and step names only — never a person's name, email or a token.
  add column provisioning_state jsonb not null default '{}'::jsonb,
  -- The operator's idempotency key for tenants.provision: a retry resumes.
  add column provision_key      uuid unique;


-- ----------------------------------------------------------------------------
-- 5. platform.operator_audit — append-only
-- ----------------------------------------------------------------------------
create table platform.operator_audit (
  id                uuid        primary key,
  at                timestamptz not null default transaction_timestamp(),
  operator_issuer   text        not null check (length(operator_issuer) between 1 and 300),
  operator_subject  text        not null check (length(operator_subject) between 1 and 300),
  action            text        not null check (action ~ '^[a-z][a-z_.]{2,63}$'),
  subject_tenant_id uuid        references platform.tenant (id),
  -- Ids, step names and outcomes. Never a token, an email or a body.
  detail            jsonb       not null default '{}'::jsonb
);
create index operator_audit_tenant_ix on platform.operator_audit (subject_tenant_id, at desc);
create trigger operator_audit_append_only
  before update or delete on platform.operator_audit
  for each row execute function app.forbid_mutation();
-- 0001's default privileges granted app_user SELECT on every platform table.
revoke all on platform.operator_audit from app_user;

comment on table platform.operator_audit is
  'Every operator-plane act (provision, activate, suspend, reactivate, reissue, sign-in). OPERATOR-ONLY: app_user holds nothing. Append-only.';


-- ----------------------------------------------------------------------------
-- 6. platform.tenant_ops_summary() — the directory, counts only
-- ----------------------------------------------------------------------------
-- SECURITY DEFINER: the owner (the migrator) reads across tenants, as the
-- route lookups of 0023 do. If the owner ever cannot bypass RLS, the counts
-- come back zero and the registry rows are still listed — wrong-looking,
-- never a leak. Granted to erp_operator by db:migrate's convergence
-- (packages/ops/src/converge.ts), never to app_user.
create function platform.tenant_ops_summary()
returns table (
  tenant_id          uuid,
  slug               text,
  legal_name         text,
  status             text,
  jurisdiction_code  text,
  template_id        text,
  created_at         timestamptz,
  activated_at       timestamptz,
  suspended_at       timestamptz,
  devices_ever       int,
  devices_active     int,
  users_active       int,
  locations          int,
  last_seen_at       timestamptz,
  owner_invite_state text
)
language sql stable security definer
set search_path = pg_catalog, platform, app
as $$
  select t.id, t.slug, t.legal_name, t.status, t.jurisdiction_code, t.template_id,
         t.created_at, t.activated_at, t.suspended_at,
         (select count(*)::int from app.device d where d.tenant_id = t.id),
         (select count(*)::int from app.device d where d.tenant_id = t.id and d.status = 'active'),
         (select count(*)::int from app.user_account u
           where u.tenant_id = t.id and u.status = 'ACTIVE' and u.deleted_at is null),
         (select count(*)::int from app.location l
           where l.tenant_id = t.id and l.deleted_at is null and l.is_active and l.kind <> 'TRANSIT'),
         (select max(d.last_seen_at) from app.device d where d.tenant_id = t.id),
         coalesce((
           select case
                    when i.outcome = 'redeemed' then 'redeemed'
                    when i.consumed_at is null and i.expires_at > transaction_timestamp() then 'live'
                    when i.consumed_at is null then 'expired'
                    else i.outcome
                  end
             from app.account_invite i
            where i.tenant_id = t.id and i.purpose = 'tenant_owner'
            order by (i.outcome = 'redeemed') desc nulls last, i.created_at desc
            limit 1), 'none')
    from platform.tenant t
$$;
revoke all on function platform.tenant_ops_summary() from public;
