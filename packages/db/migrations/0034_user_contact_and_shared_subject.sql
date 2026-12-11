-- ============================================================================
-- 0034 — A user's contact details, and the one cross-tenant question a tenant
-- is allowed to ask about an identity (docs/proposals/onboarding-iam-operator.md
-- §2, decision D4).
--
-- 1. app.user_account.email / phone
--    DISPLAY AND INVITE DELIVERY ONLY. Sign-in maps the IdP's iss + sub to a
--    user and nothing else (identity/oidc.ts); an email is never an identity
--    here. The authoritative copy lives at the IdP; this one is what the
--    People screen shows and what an invite is addressed to.
--
-- 2. platform.subject_held_elsewhere(issuer, subject, active_only) → boolean
--    One person (an outside accountant, an owner of two businesses) may hold a
--    user_account in several tenants under ONE IdP subject. When tenant A
--    disables them, the IdP subject itself may be deactivated ONLY if no other
--    tenant still has them ACTIVE — otherwise tenant A would lock a person out
--    of tenant B. And tenant A may REACTIVATE the IdP subject only if no other
--    tenant holds them AT ALL — otherwise tenant A could undo a deactivation
--    made for someone else's reasons. Answering either needs a read across
--    tenants, so it is a
--    SECURITY DEFINER function that returns a single boolean and nothing else:
--    no tenant id, no count, no row. The API uses the answer to decide whether
--    to call the IdP and NEVER sends it to a client (D4 rule 1: nothing a
--    tenant can observe reveals that a person belongs to another tenant).
--
--    Like platform.claim_enrolment_code, it works because its owner (the
--    migrator) bypasses RLS. If the owner ever cannot, it sees only the
--    caller's own tenant's rows, finds nobody "elsewhere", and the caller
--    would deactivate — so the function REFUSES to run without a tenant
--    context, and the API treats any error as "held elsewhere" (leave the
--    IdP subject exactly as it is). Failing toward "do not lock a person out" is the direction
--    that cannot leak and cannot strand another tenant's staff; tenant access
--    itself is removed by app.user_account.status, which sign-in checks on
--    every request, not by the IdP.
-- ============================================================================

alter table app.user_account
  add column email text,
  add column phone text;

alter table app.user_account
  add constraint user_account_email_shape check (
    email is null
    or (email = lower(btrim(email))
        and length(email) between 3 and 254
        and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
        -- RFC 2606: .invalid never routes. The platform uses it for the
        -- placeholder address of a person with no email (D4 rule 4); a real
        -- address can never be one.
        and email !~ '\.invalid$')
  ),
  add constraint user_account_phone_shape check (
    phone is null or phone ~ '^\+[1-9][0-9]{6,14}$'   -- E.164
  );

create index user_account_email_ix
  on app.user_account (tenant_id, email)
  where email is not null and deleted_at is null;

comment on column app.user_account.email is
  'Display and invite delivery only, lower-case. NEVER an identity — sign-in maps iss+sub (02 §2.2). The IdP holds the authoritative copy.';
comment on column app.user_account.phone is
  'E.164. Display only.';

create function platform.subject_held_elsewhere(p_issuer text, p_subject text, p_active_only boolean)
returns boolean
language plpgsql stable security definer
set search_path = pg_catalog, app
as $$
declare
  v_tenant uuid := app.current_tenant();
begin
  if v_tenant is null then
    raise exception 'subject_held_elsewhere: no tenant context';
  end if;
  return exists (
    select 1
      from app.user_account u
     where u.subject_issuer = p_issuer
       and u.subject_ref    = p_subject
       and u.tenant_id     <> v_tenant
       and u.deleted_at    is null
       and (not p_active_only or u.status = 'ACTIVE')
  );
end
$$;

revoke all on function platform.subject_held_elsewhere(text, text, boolean) from public;
grant execute on function platform.subject_held_elsewhere(text, text, boolean) to app_user;

comment on function platform.subject_held_elsewhere(text, text, boolean) is
  'D4: does any tenant OTHER than the caller''s hold this IdP subject (active only, or at all)? One boolean, never sent to a client. Decides only whether the API may deactivate or reactivate the IdP subject.';
