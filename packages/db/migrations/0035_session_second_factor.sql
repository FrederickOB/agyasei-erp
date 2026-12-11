-- ============================================================================
-- 0035 — A session remembers whether its sign-in used a second factor
-- (02-security §2.2, "Second factor"; docs/proposals/onboarding-iam-operator.md
-- PR B).
--
-- §2.2 requires a second factor (TOTP) at sign-in for any user holding a
-- permission flagged is_sensitive. The factor itself lives at the IdP — no
-- seed, code or recovery code is ever stored here. What the API can check is
-- the id_token's `amr` claim (RFC 8176): `mfa` means the IdP verified two
-- factors for THIS sign-in. The API refuses a sign-in without it for a user
-- who needs it (identity/service.ts).
--
-- A role can be granted AFTER someone signed in with a password alone. So the
-- session records what its sign-in proved, and the refresh path re-asks the
-- question: a session without a second factor, whose user now holds a
-- sensitive permission, is revoked with reason 'second_factor_required' and
-- the person signs in again, this time with the second step.
--
-- Existing sessions default to FALSE: their sign-in was never checked. A
-- holder of a sensitive permission is therefore asked to sign in again (with
-- the second step) at their next refresh after this ships. That is the rule
-- applied as written, decided by the founder on 11 December 2026.
-- ============================================================================

alter table app.device_session
  add column second_factor boolean not null default false;

comment on column app.device_session.second_factor is
  'TRUE when the IdP sign-in that opened this session verified two factors (id_token amr contains "mfa"). Never a credential: a record of what was proved.';

alter table app.device_session
  drop constraint device_session_revoked_reason_check,
  add constraint device_session_revoked_reason_check check (revoked_reason in
    ('signed_out', 'refresh_reuse', 'device_retired', 'user_disabled', 'admin', 'second_factor_required'));
