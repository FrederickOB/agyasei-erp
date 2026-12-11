-- ============================================================================
-- 0039 — Leads: platform.demo_request (PR F)
--
-- A prospect asks for a demo on the marketing site. The row is PLATFORM data,
-- not tenant data: no tenant owns it until an operator provisions one from it.
--
-- 1. platform.demo_request. OPERATOR-ONLY (0036's class): app_user holds no
--    privilege on it at all, so no tenant request — whatever it asks — can read
--    a lead. The operator plane reads it and may change only the status
--    columns (grants: packages/ops/src/converge.ts).
--
-- 2. platform.submit_demo_request(...) — the ONLY way in. SECURITY DEFINER,
--    granted to app_user, because the public endpoint runs as the ordinary
--    API role with no tenant. Wiring the operator credential to an
--    unauthenticated endpoint would put the strongest database role behind the
--    weakest door (proposal §2, "A change from the brief").
--    The abuse limits live HERE, not only in process memory, so they hold
--    across machines and restarts: 5 an hour per address, 200 a day overall,
--    and one request per (email, company) a day. It answers 'accepted',
--    'duplicate' or 'limited'; the endpoint tells the browser the same thing
--    in every case.
--
-- 3. The address is never stored. `ip_hash` is HMAC-SHA-256(pepper, address),
--    computed by the API with a secret pepper (DEMO_REQUEST_IP_PEPPER), so the
--    column cannot be reversed by enumerating the address space.
--
-- 4. Retention. `purge_after` defaults to a year; platform.purge_demo_requests()
--    deletes what has passed it, run daily by the jobs worker
--    (leads.purge_expired). A converted lead is purged too: the tenant it
--    became is the record from then on.
--
-- 5. platform.operator_audit gains `subject_lead_id`. Deliberately NOT a
--    foreign key: the audit is append-only and must outlive a purged lead.
-- ============================================================================

create table platform.demo_request (
  id                  uuid        primary key,
  created_at          timestamptz not null default transaction_timestamp(),
  name                text        not null check (length(btrim(name)) between 1 and 120),
  company             text        not null check (length(btrim(company)) between 1 and 200),
  email               text        not null check (length(email) between 3 and 254 and email = lower(email)
                                                  and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  phone               text        check (phone is null or length(phone) between 5 and 32),
  country_code        char(2)     not null check (country_code ~ '^[A-Z]{2}$'),
  outlets_band        text        not null check (outlets_band in ('1', '2-5', '6-20', '21+')),
  message             text        check (message is null or length(message) <= 2000),
  source              text        not null default 'marketing' check (source ~ '^[a-z][a-z_]{1,31}$'),
  status              text        not null default 'new'
                                  check (status in ('new', 'contacted', 'qualified', 'converted', 'rejected')),
  status_changed_at   timestamptz,
  converted_tenant_id uuid        references platform.tenant (id),
  ip_hash             bytea       not null check (length(ip_hash) = 32),
  purge_after         date        not null default (current_date + 365),
  constraint demo_request_converted_pairs check ((status = 'converted') = (converted_tenant_id is not null))
);
create index demo_request_created_ix on platform.demo_request (created_at desc);
create index demo_request_status_ix on platform.demo_request (status, created_at desc);
create index demo_request_ip_ix on platform.demo_request (ip_hash, created_at desc);
create index demo_request_purge_ix on platform.demo_request (purge_after);
-- 0001's default privileges granted app_user SELECT on every platform table.
revoke all on platform.demo_request from app_user;

comment on table platform.demo_request is
  'Demo requests from the marketing site. OPERATOR-ONLY: app_user holds nothing; inserts only through platform.submit_demo_request(). The client address is stored only as HMAC(pepper, address).';


create function platform.submit_demo_request(
  p_id           uuid,
  p_name         text,
  p_company      text,
  p_email        text,
  p_phone        text,
  p_country_code text,
  p_outlets_band text,
  p_message      text,
  p_ip_hash      bytea
)
returns text
language plpgsql security definer
set search_path = pg_catalog, platform
as $$
declare
  v_email text := lower(btrim(p_email));
begin
  -- One submission at a time, so the counts below are exact under concurrency.
  -- Submissions are rare; the lock costs nothing that matters.
  perform pg_advisory_xact_lock(hashtext('platform.demo_request'));

  if (select count(*) from platform.demo_request
       where ip_hash = p_ip_hash and created_at > transaction_timestamp() - interval '1 hour') >= 5 then
    return 'limited';
  end if;
  if (select count(*) from platform.demo_request
       where created_at > transaction_timestamp() - interval '1 day') >= 200 then
    return 'limited';
  end if;
  if exists (select 1 from platform.demo_request
              where email = v_email and lower(company) = lower(btrim(p_company))
                and created_at > transaction_timestamp() - interval '1 day') then
    return 'duplicate';
  end if;

  insert into platform.demo_request
    (id, name, company, email, phone, country_code, outlets_band, message, ip_hash)
  values
    (p_id, btrim(p_name), btrim(p_company), v_email, nullif(btrim(p_phone), ''), upper(p_country_code),
     p_outlets_band, nullif(btrim(p_message), ''), p_ip_hash);
  return 'accepted';
end
$$;

revoke all on function platform.submit_demo_request(uuid, text, text, text, text, text, text, text, bytea) from public;
grant execute on function platform.submit_demo_request(uuid, text, text, text, text, text, text, text, bytea) to app_user;


create function platform.purge_demo_requests()
returns integer
language sql security definer
set search_path = pg_catalog, platform
as $$
  with gone as (delete from platform.demo_request where purge_after < current_date returning 1)
  select count(*)::int from gone
$$;
revoke all on function platform.purge_demo_requests() from public;
-- Granted to erp_jobs by db:migrate's convergence (packages/ops/src/converge.ts).


alter table platform.operator_audit add column subject_lead_id uuid;
create index operator_audit_lead_ix on platform.operator_audit (subject_lead_id, at desc) where subject_lead_id is not null;
