# Proposal — In-app sign-in, company onboarding, operator console, marketing site

**Status:** ACCEPTED WITH DECISIONS (11 December 2026). Build in progress. · **Date:** 11 December 2026

> **Decisions taken by the founder, 11 December 2026**
> - **D1 → Option B.** Zitadel's hosted login on our own subdomain, styled to match. Passwords and
>   TOTP codes never pass through our API, and `02-security` §2.2 stays as written. So the
>   `IdpSessionClient`, the `/auth/login/*` routes, `IDP_FLOW_KEY` and `AUTH_UI` below are **not
>   built**. Onboarding and invites send the user to the hosted page through a Zitadel invite code
>   and return through the existing `/auth/callback` (§3.2 as amended).
> - **D2 → New flow before launch.** Tenant #1 is to be onboarded through the new invite link
>   before 1 January 2027. This is the higher-risk choice, so two safeguards stay in place: the
>   flow must be deployed and drilled end to end on the POC by **20 December 2026**, and
>   `bootstrapFirstAdmin` / `poc:setup` remain as the fallback. They are not deleted.
> - **D3 → Placeholder.** One `PRODUCT_NAME` constant until a name is chosen.
> - **D4** rules are accepted as written.
> - **Build order:** PR A first.
> - **D5 → Second factor enforced as written** (founder, 11 December 2026, during PR B). 02-security
>   §2.2 requires a second factor for anyone holding an `is_sensitive` permission. The counter-staff
>   template holds `cash.session.close`, which is sensitive, so **counter staff need an
>   authenticator app too**. No architecture change. A tenant that wants clerks without one moves
>   till-close to a supervisor role, which is a data change.
> - **Custom sign-in domain:** Zitadel Cloud includes one only from Pro (US$100/month, December
>   2026), and the POC runs at zero hosting cost. So the hosted page stays on the instance hostname,
>   branded. PR B makes a later move a configuration change (`OIDC_SUBJECT_ISSUER`).
**Amends, if accepted:** `ADR-0003` A4 (provider-generic sign-in), `02-security` §2.2 (who sees the
primary credential) and §2.8 (operator access). Those amendments are written only after sign-off.

This turns the onboarding brief into schema changes and API contracts, and lists the four decisions
that have to be made before building (§1). Read §1 first. The rest is ready to build once those are
settled.

---

## 0. What the code does today

| Area | Today | Gap the brief names |
|---|---|---|
| Sign-in | PWA runs authorization code + PKCE against the IdP's **hosted** page; posts the `id_token` with a DPoP proof to `POST /auth/session` (`identity/oidc.ts`, `web/data/auth/oidc.ts`) | User leaves our site to sign in |
| First admin | `bootstrapFirstAdmin` (`identity/first-admin.ts`), run by a script, needs the IdP `sub` pasted in by hand; issues a 15-minute enrolment code; closed for good once any device enrols | Manual, and a 15-minute code is too short for a person working through onboarding |
| Staff | `admin.users.create` takes an optional `subjectRef`, also pasted in by hand | No lookup or creation at the IdP |
| Multi-tenant people | Already possible: `user_account_subject_uq` is `(tenant_id, subject_issuer, subject_ref)`, and the tenant comes from the **device**, never the IdP | Nothing to fix. The design below keeps this |
| Operator plane | `operatorProcedure` accepts only the dev HS256 `platform_operator` claim; production mints only tenant tokens | **No production operator sign-in at all** |
| Templates | `applyTemplate` takes `z.literal('construction-materials-gh')` | A non-construction tenant would get 219 cement/hardware SKUs |
| Locations | Only `applyTenant1Locations` (tenant #1's 25 outlets) | No API or UI to add a branch |
| Price list | `DevicePriceListGate` always asks | Asks even when there is only one choice |

The work fits the platform. It needs no change to how isolation, money or sync work. Four points
need a decision, because each one changes a rule that is already written down.

---

## 1. Decisions needed before building

### D1 — Should passwords pass through our API?

The brief asks for sign-in, password setup and TOTP inside our own pages, with the API calling
Zitadel's Session v2 API behind the scenes. That works, and Zitadel supports it: its own Login V2
app is built the same way. But it changes three things that `02-security` §2.2 currently relies on:

1. **The API process sees plaintext passwords and TOTP codes while a request is in flight.**
   Nothing is stored, so "no password material in our schema" still holds. But a logging mistake,
   an error reporter or a heap dump can now leak them. Today those values never reach our servers.
2. **The service user needs Zitadel's `IAM_LOGIN_CLIENT` role**, which can create a session for
   *any* user on the instance. Anyone who steals the API's secrets can then sign in as anyone,
   operators included. Today, stealing the API's secrets gets you our signing keys, not the IdP.
3. **The IdP's per-IP rate limit stops working.** Every attempt arrives from our API's address.
   We would have to forward the client IP and run our own per-account limit: backoff after 4
   failures, lockout at 10 in 15 minutes, as §2.2 requires.

It also makes A4's "provider-generic" much weaker. Zitadel has a session API, Keycloak and Auth0 only
have the deprecated password grant, so moving to another provider later would mean rebuilding the
sign-in screens.

| Option | User experience | Security cost | Effort |
|---|---|---|---|
| **A. In-app, through our API** (as briefed) | Never leaves our pages | Items 1–3 above, written into §2.2 as an amendment with the controls below | Highest |
| **B. Zitadel's hosted login on our own subdomain** (`auth.<product>`), styled to match | Same domain family and same look, but a separate page | None. §2.2 is unchanged | Low |

If **A**, these controls are part of the build, not extras: the `/auth/*` and `/onboard/*` routes do
not log bodies (enforced by a test that pipes a known password through every route and searches the
log output); the login PAT lives only in the API's secrets and nowhere else; the client IP goes to
Zitadel as `X-Forwarded-For` alongside our own limiter; and TOTP is **required** for any account
holding an `is_sensitive` permission. The owner holds every permission, so the owner always enrols
TOTP.

**Recommendation:** B is the safer choice and gives the brief's result in all but name. If not
leaving our domain is a firm product requirement, A is buildable with the controls above. Either
way, the PWA keeps the hosted path behind `AUTH_UI=hosted|in-app`, so changing our minds is a
config change.

### D2 — Tenant #1 goes live in three weeks

The launch is 1 January 2027 (`CLAUDE.md` §1). Every user signs in through this code, and that is
the riskiest thing to change three weeks before a pilot opens. **Proposed default:** build all of
this behind flags; onboard tenant #1 with the current path (`poc:setup` / `bootstrapFirstAdmin`)
unless parts B and C (§6) are merged, deployed and drilled by **20 December 2026**; switch
tenant #1 to the new sign-in after go-live, not before.

### D3 — The product's name

The marketing site, the operator console and the sign-in screens all need a product name. It
cannot be tenant #1's branding (`ADR-0006`). Until one is given, the code uses a single build-time
constant (`PRODUCT_NAME`) and nothing else hard-codes it.

### D4 — A person who belongs to several companies

An outside accountant may hold accounts in several tenants under one Zitadel user. Three rules stop
that from becoming a leak between tenants. They follow from §2.1 and are listed so they can be
checked:

1. **No answer reveals whether an email already has an account.** `admin.users.create` returns the
   same response shape either way, an invite link. When the link is opened, the server decides
   whether to show "set your password" or "sign in". Otherwise tenant A could find out that a
   person already uses the product, possibly with a competitor.
2. **A tenant admin can lock, reset or disable the Zitadel user only if that person belongs to no
   other tenant.** Otherwise the action only removes their access in this tenant, and a full
   lockout or reset is an operator action. The check is a narrow platform function that returns a
   true/false the client never sees (§2.3).
3. **A tenant never edits the person's email or password.** It edits its own `user_account`
   (display name, roles, status) and nothing else.
4. **(Added while building PR A.) A shared identity must be proven by email.** Here is the attack
   it closes. Tenant A's admin creates a user for `victim@x.com`, then opens that user's
   set-password link and chooses a password. Later, tenant B's admin adds `victim@x.com`, the email
   lookup finds tenant A's user, and B links to it. Tenant A's admin can now sign in to tenant B's
   devices. So the rules are:
   - A person **with an email** gets an identity that can be shared between tenants, but **only
     the mailbox owner can set its password**: Zitadel sends the code to the address, and no
     tenant admin ever sees it. The lookup links only to a user whose email is **verified**.
   - A person **without an email** (common at a counter) gets an identity that belongs to this
     tenant alone: no email, a tenant-qualified username, never returned by any lookup. The admin
     hands over its one-time set-up link in person, as with enrolment codes. Such a user can never
     be linked from another tenant.
   - Either way, the admin sees the same response, so the lookup reveals nothing (rule 1).

---

## 2. Schema migrations

Numbers are assigned as each PR merges; PR A took `0034`. Every `app.*` table goes through `app.new_tenant_table`/
`tenantTable()` with forced RLS and is mirrored in `packages/db/src/schema.ts`. Platform tables are
covered by `0027_platform_rls.sql`.

### Invites (PR C; number at merge) — `app.account_invite` and its lookup index

One table for both the owner's onboarding link and staff invites. Someone opening `/onboard?token=…`
or `/invite?token=…` has no tenant yet, so a lookup index on the platform side resolves the hash to
the tenant. This copies the existing `platform.publish_enrolment_code` pattern exactly.

```sql
-- via app.new_tenant_table('account_invite'): tenant_id, id, write_id, hlc, timestamps, RLS
  token_hash        bytea       not null,          -- sha256(32 random bytes); the token is never stored
  purpose           text        not null check (purpose in ('tenant_owner','staff')),
  user_id           uuid        not null,          -- (tenant_id, user_id) → app.user_account
  -- tenant_owner only: the first device this link may enrol (02 §2.7)
  device_label      text,
  device_form_factor text check (device_form_factor in ('tablet','phone','laptop')),
  device_location_id uuid,                         -- null = head-office laptop (02 §2.5)
  issued_by_kind    text        not null check (issued_by_kind in ('operator','user')),
  issued_by_ref     text        not null,          -- operator subject, or the admin's user id
  expires_at        timestamptz not null,
  consumed_at       timestamptz,
  outcome           text check (outcome in ('redeemed','cancelled','superseded')),
  check (purpose <> 'tenant_owner' or (device_label is not null and device_form_factor is not null)),
  check (expires_at <= created_at + interval '72 hours'),
  foreign key (tenant_id, user_id) references app.user_account (tenant_id, id),
  foreign key (tenant_id, device_location_id) references app.location (tenant_id, id)
create unique index account_invite_hash_uq on app.account_invite (tenant_id, token_hash);
create unique index account_invite_live_owner_uq on app.account_invite (tenant_id)
  where purpose = 'tenant_owner' and consumed_at is null;      -- one live owner link at a time

create table platform.account_invite_index (            -- hash → tenant, nothing else
  token_hash bytea primary key, tenant_id uuid not null, invite_id uuid not null);
create function platform.publish_account_invite(bytea, uuid) ... security definer;  -- inserts for app.current_tenant() only
create function platform.resolve_account_invite(bytea) returns uuid ... security definer;  -- tenant id or null
```

**The one-time invariant, enforced in the database as well as the API.** A `tenant_owner` invite
can only be issued or redeemed while `app.device` has no rows. A `before insert` trigger refuses
the insert when a device exists. Redemption takes a transaction advisory lock on the tenant and
counts devices again, so two people opening the link at once cannot both enrol. The moment the
first device enrols, the invite is consumed and further codes come from the Devices screen, exactly
as `first-admin.ts` works now. `bootstrapFirstAdmin` stays for the script path (D2).

### 0034 (PR A, built) — `app.user_account` contact fields, and `platform.subject_held_elsewhere`

```sql
alter table app.user_account
  add column email text,             -- display and invite delivery only. NEVER an identity:
  add column phone text;             -- sign-in maps iss+sub only (oidc.ts header, unchanged)
create index user_account_email_ix on app.user_account (tenant_id, lower(email));
```

### Operator plane (PR C; number at merge)

```sql
alter table platform.tenant
  add column template_id text,
  add column suspended_at timestamptz, add column suspend_reason text,
  add column provisioning_state jsonb not null default '{}'::jsonb; -- saga checkpoints, §3.3

create table platform.operator_audit (                  -- append-only; no UPDATE/DELETE grant
  id uuid primary key, at timestamptz not null default now(),
  operator_issuer text not null, operator_subject text not null,
  action text not null, tenant_id uuid, lead_id uuid, detail jsonb not null default '{}');

-- Counts and timestamps only, no business data, for the tenants directory. SECURITY DEFINER
-- and granted to the operator role only. §2.8 governs reading a tenant's DATA; this reads none.
create function platform.tenant_ops_summary()
  returns table (tenant_id uuid, devices_active int, users_active int, locations int,
                 last_sync_at timestamptz, open_exceptions int, owner_invite_state text) ...;
```

(`platform.subject_held_elsewhere` moved to `0034`, built in PR A.)

**Operators are listed in an environment variable, not a table.** `OPERATOR_SUBJECTS` is a list of
`issuer|sub` pairs. Someone who gets write access to the database can then add a table row but
still cannot become an operator.

### Leads (PR F; number at merge) — `platform.demo_request`

```sql
create table platform.demo_request (
  id uuid primary key, created_at timestamptz not null default now(),
  name text not null, company text not null, email text not null, phone text,
  country_code char(2) not null, outlets_band text not null
    check (outlets_band in ('1','2-5','6-20','21+')),
  message text check (length(message) <= 2000),
  source text not null default 'marketing',
  status text not null default 'new'
    check (status in ('new','contacted','qualified','converted','rejected')),
  converted_tenant_id uuid references platform.tenant (id),
  ip_hash bytea not null,               -- HMAC(pepper, ip): abuse control, never the raw IP
  purge_after date not null default (current_date + 365));

-- The public endpoint writes through this function alone.
create function platform.submit_demo_request(...) returns uuid ... security definer;
grant execute on function platform.submit_demo_request to erp_api;
```

**A change from the brief:** inserts go through a narrow function granted to the ordinary API role,
**not through `AdminRunner`**. `AdminRunner` is the operator-plane pool. Wiring it to an
unauthenticated public endpoint would put the strongest database credential behind the weakest
door. The operator console reads leads through `AdminRunner` as normal.

**No migration needed for:** the generic template (seed code), creating locations
(`app.location_closure` is already trigger-maintained, `0005`), or QR enrolment (presentation only).

---

## 3. API contracts

### 3.1 Identity adapter (`apps/api/src/identity/idp/`)

```ts
export interface IdpUser { readonly subject: string; readonly hasPassword: boolean; readonly state: 'active'|'inactive'|'locked' }

export interface IdpAdminClient {
  findByEmail(email: string): Promise<IdpUser | null>;              // verified email only
  createHuman(p: { email: string; givenName: string; familyName: string; phone?: string }): Promise<IdpUser>;
  requestPasswordCode(subject: string): Promise<string>;            // returnCode; never emailed by us blind
  setPasswordWithCode(subject: string, code: string, password: string): Promise<void>;
  deactivate(subject: string): Promise<void>;
  reactivate(subject: string): Promise<void>;
}

export interface IdpSessionClient {                                  // D1 option A only
  startLogin(p: { nonce: string; clientIp: string }): Promise<LoginFlow>;
  checkPassword(f: LoginFlow, loginName: string, password: string): Promise<LoginStep>;
  checkTotp(f: LoginFlow, code: string): Promise<LoginStep>;
  startTotpEnrolment(f: LoginFlow): Promise<{ otpauthUri: string }>;  // passed to the client once, never stored
  verifyTotpEnrolment(f: LoginFlow, code: string): Promise<LoginStep>;
  finish(f: LoginFlow): Promise<{ idToken: string }>;                // OIDC v2 CreateCallback + code exchange
}
type LoginStep = { next: 'totp' | 'totp_enrol' | 'done'; flow: LoginFlow };
```

The implementations are `ZitadelIdp` (UserService v2, SessionService v2, OIDCService v2) and
`FakeIdp` (in memory, for every Vitest/PGlite suite and Playwright run). The fake must reproduce
Zitadel's error codes as well as its successes.

`LoginFlow` is **not kept on the server**. The client receives a short-lived encrypted token
(`A256GCM` under a key from `IDP_FLOW_KEY`, 10-minute expiry). It carries the Zitadel session
id and token, the auth-request id, the PKCE verifier, the nonce and the device `jkt`. Every step must
come with a DPoP proof from that same `jkt`. That avoids storing state that multiple API machines
would otherwise have to share.

### 3.2 HTTP routes (Fastify, beside `identity/routes.ts`; bodies are never logged)

> **As built in PR C (D1 = B).** The `/auth/login/*` and `/auth/password/*` rows below are not
> built. The invite routes are:
>
> | Route | Body | Returns |
> |---|---|---|
> | `POST /invite/inspect` | `{ token }` | `{ purpose, companyName, displayName, emailMasked, expiresAt, device }`. Read-only. `no-store` |
> | `POST /onboard/enrol` | `{ token, publicJwk, idempotencyKey, appVersion? }` + DPoP from the **new** key | The `/auth/enrol` response. It enrols the business's **first** device only. The owner then signs in through the ordinary hosted flow; the password and authenticator are set on Zitadel's page from the invitation email that `linkOrCreateIdentity` sent |
> | `POST /invite/accept` | `{ token }` | `{ setupUrl }`: Zitadel's own hosted set-up page (`/v2/users/{id}/invite_code`). Only for a person with **no email** who has never signed in. An email identity is refused (D4: its code goes only to the mailbox). An IdP failure releases the link so it can be retried |
>
> **The tenant comes from the token's route row, never from the request.** Tokens are 32 random
> bytes, and only `sha256` is stored. A link lasts 72 hours, and reissuing it supersedes the
> earlier one. The owner link has three more protections: an advisory lock plus a re-check make it
> one-time even under a race; a trigger refuses to issue one once any device exists; and any
> device enrolment, including an ordinary code, retires a live owner link. A suspended tenant
> refuses these routes, sign-in, refresh and every authenticated request (`403 tenant_suspended`).
> A device's outbox is kept until the tenant is reactivated.

**As proposed (D1 = A — superseded):**

| Route | Body | Returns |
|---|---|---|
| `POST /auth/login/start` | `{ nonce }` + DPoP | `{ flow }` |
| `POST /auth/login/password` | `{ flow, loginName, password }` | `{ next, flow }` or the existing `/auth/session` response |
| `POST /auth/login/totp` | `{ flow, code }` | the `/auth/session` response |
| `POST /auth/password/forgot` | `{ loginName }` | `202` **always** (no account enumeration) |
| `POST /auth/password/reset` | `{ flow?, subjectHint, code, password }` | `204` |
| `POST /invite/inspect` | `{ token }` | `{ purpose, companyName, displayName, emailMasked, expiresAt, mode: 'set_password'\|'sign_in' }` |
| `POST /invite/accept` | `{ token, password?, nonce }` + DPoP | `{ next, flow }` → continues through `/auth/login/*` |
| `POST /onboard/enrol` | `{ token, flow-completed id_token handle, device: { label? } }` + DPoP from the **new** key | `{ deviceId, session }`: enrols and signs in at once |

The last step does the owner's onboarding in one go. It runs the existing `svc.enrol` without a
human-typed code (the invite stands in for the code and is consumed in the same transaction), then
`svc.signIn` with the `id_token` whose nonce prefix is this key's `jkt`. DPoP binding and the
6-digit PIN set-up in `AuthGate.tsx` are unchanged.

### 3.3 Operator sign-in and router (`/operator/trpc`, a separate audience)

- **Sign-in:** the same OIDC flow (hosted or in-app, D1), then four checks: `(iss, sub)` must be in
  `OPERATOR_SUBJECTS`; the `id_token`'s `amr` must include `mfa` (`secondFactorProved`, as for
  tenant users since PR B — Zitadel adds `mfa` whenever two factors were checked; `otp` alone is
  not enough); the issuer must be exactly
  `OIDC_ISSUER`; and the browser key must sign a DPoP proof. The token issued is `aud: erp-operator`,
  lasts 30 minutes, has **no `tid`** and is bound to the browser key. The tenant verifier already
  requires exactly `aud = erp-api` (`tokens.ts`), so an operator token is refused on every tenant
  route, and the operator verifier refuses tenant tokens the same way. The dev HS256
  `platform_operator` path stays dev-only.
- **Router:**

| Procedure | Input → output |
|---|---|
| `tenants.list` | `{ status?, jurisdiction?, q?, cursor? }` → rows + `tenant_ops_summary` counts + `canActivate` |
| `tenants.get` | `{ tenantId }` → registry row, readiness, unconfirmed tax codes, owner-invite state, audit tail |
| `tenants.provision` | `{ idempotencyKey, legalName, slug, jurisdictionCode, templateId, owner: { displayName, email, phone? }, firstDevice: { label, formFactor, location: 'head_office' \| 'first_outlet', firstOutletName? }, leadId? }` → `{ tenantId, onboardingLink, expiresAt }` |
| `tenants.activate` / `suspend {reason}` / `reactivate` | the existing tax-confirmation gate is kept; every action writes `operator_audit` |
| `tenants.reissueOnboardingLink` | refused with `PRECONDITION_FAILED` once any device has enrolled |
| `leads.list` / `get` / `setStatus` / `convert` | `convert` returns wizard defaults; the link is set by `provision({ leadId })` |
| `catalog.jurisdictions` / `catalog.templates` | read-only lists |

`provision` touches three systems (the platform database, the tenant's RLS context and Zitadel), so
it cannot run as one transaction. Instead, each step is idempotent and saves a checkpoint in
`platform.tenant.provisioning_state`. Re-running with the same `idempotencyKey` resumes from the
last completed step.

**Tax rates are never confirmed from the operator console.** It shows unconfirmed rates. Confirming
one is the qualified practitioner's act (§2.8).

> **As built in PR C.**
> - **Sign-in.** `GET /operator/config` and `POST /operator/session` (`{code, codeVerifier,
>   redirectUri, nonce}` + DPoP; code only, no raw `id_token` path). The console has its own OIDC
>   client (`OPERATOR_OIDC_CLIENT_ID`) and exactly one redirect URI, `${OPERATOR_WEB_URL}/callback`.
>   Checks run in this order: nonce bound to the key, then redirect URI, then code exchange, then
>   `id_token` (issuer pinned), then replay, then `OPERATOR_SUBJECTS`, then `mfa`. Membership is
>   checked before the second factor, so a non-operator learns nothing about what the IdP proved.
>   `OPERATOR_SUBJECTS` is re-checked **on every request**, so removing someone ends their access
>   at once.
> - **Separation.** `/operator/trpc` is its own tRPC instance with its own context. Any credential
>   there that is not a valid operator token is `403`, a tenant's included. An operator token is
>   `401` on every tenant route, because the audience differs.
> - **Registry access under RLS.** `erp_operator` is NOBYPASSRLS, and `platform.tenant` has forced
>   RLS. Before 0036, the operator plane would have seen nothing in production. Now each operator
>   statement acts on **one** registry row with that tenant's id in the GUC (`0036` gives the
>   policies `with check`). Listing goes through the SECURITY DEFINER
>   `platform.tenant_ops_summary()`, which returns counts only. A test runs the whole plane as a
>   real NOBYPASSRLS `erp_operator` holding exactly the converged grants.
> - **`tenants.provision` steps:** `registry → template → network → identity → owner → invite`.
>   - The tenant id is derived from the idempotency key.
>   - The same key with different input is `CONFLICT`.
>   - A replay after success issues a fresh link that supersedes the last one, unless a device has
>     enrolled.
>   - **`network`** is new: the root GROUP location, named for the business, in an operator-entered
>     IANA `timezone` (a new required input, since a jurisdiction can span zones). The owner's role
>     is held at the root. Before this, only tenant #1's outlet tree created a root.
>   - `firstDevice.location` is `'head_office'` or, since PR D, `'first_outlet'` with
>     `firstOutletName` and `firstOutletCode` (default `MAIN`). The branch is created by the same
>     `createLocation` the locations API uses, with a deterministic id, so a resumed provision
>     makes it once; the owner's first device is enrolled at it.
>   - The owner's email is required.
>   - `leadId` arrives with leads (PR F).
> - **`tenants.list`** takes `{ status?, q? }`, capped at 500 rows. The jurisdiction filter and
>   cursor wait for the console (PR E).
> - **Staff links (§3.4).** `admin.users.create` returns `{ userId, setupLink }`. `setupLink` is
>   non-null only when no email was given, so its presence says nothing the caller did not already
>   know (D4 rule 1). `admin.users.reissueInvite { userId }` is new. Tokens are issued in their own
>   transaction and never stored in a replayable response.

### 3.4 Tenant routers (existing `admin` router; permissions are declared on each procedure)

| Procedure | Change |
|---|---|
| `admin.users.create` | Input loses `subjectRef`, gains `email`, `phone?`. Looks up or creates the Zitadel user server-side and returns `{ userId, inviteLink, expiresAt }` whether the person is new or existing (D4.1) |
| `admin.users.setStatus` | On disable: `user_account.status` changes and the user's sessions are revoked in the same transaction (unchanged); the sync projections drop them at the next checkpoint (unchanged). The Zitadel user is deactivated **only if** no other tenant has them ACTIVE, and reactivated **only if** no other tenant holds them at all (`subject_held_elsewhere`, D4.2) |
| `admin.users.reissueInvite` | New. Staff only, and only while the user has never signed in |
| `admin.locations.create` | New. `permissionProcedure({ code: 'admin.location.manage', at: 'tenant' })`, `runIdempotent`. Input `{ name, code, kind, parentId }`. Creates the location, its paired `TRANSIT` node when it holds stock, the closure rows (trigger) and the sequence counter (`applySequenceCounters`), then refreshes `device_sync_location_scope` in the same transaction. `admin.location.manage` is already in the permission catalogue, so no new permission is needed |
| `admin.locations.update` / `deactivate` | New. Refuses to deactivate a location that has stock or an open cash session |
| `admin.devices.issueCode` | Adds `enrolUrl` (`/?enrol=XXXX-XXXX`), which the PWA turns into a QR code locally, with no network call |
| `setup.checklist` | New, read-only. Status of six steps: locations, catalogue, opening stock, staff and devices, receipt header, go-live readiness |

> **As built in PR D.**
>
> - **Migration `0037`, `app.sequence_default`.** A new location had nowhere to copy its receipt
>   format from: counters were written per outlet by the template and nothing else. The tenant now
>   owns one default per sequence key (`RECEIPT`: `{location_code}-{prefix}-{n:06d}`, prefix `RCT`,
>   blocks of 500), seeded by both templates. `createLocation` copies each default to a new
>   selling location. A tenant with no default gets a location with no counter, and the checklist
>   names it — the POS already refuses to number a receipt with no counter.
> - **Migration `0038`, incremental location closure.** 0005's trigger rebuilt the whole closure on
>   every insert, which on a live tenant re-ran the credit and device sync projections once per
>   closure row: about a minute per new branch in the test database with three devices enrolled.
>   Inserts now add only the new node's rows; updates rebuild only when a node moved or was
>   soft-deleted. A test pins that the incremental rows equal a full rebuild's.
> - **`admin.locations`** is a router: `list` (adds `isActive`, `locationTypeId`, `timezone`),
>   `types`, `create`, `update`, `deactivate`. All writes need `admin.location.manage` at the root.
>   `create` takes an optional `locationTypeId` and refuses a parent that is not an active GROUP,
>   and a code that is taken — including as another location's `TRA-` transit code. `update` keeps
>   the transit node's code and name in step. `deactivate` refuses the root, a location with active
>   children, stock on hand (transit included) or an open till; it closes the transit node with it.
>   The sync projections follow through the existing triggers, in the same transaction.
> - **`enrolUrl` uses the fragment**, `/#enrol=XXXX-XXXX`, not `/?enrol=`: a fragment never reaches
>   the static host, so the code is never in its logs. The PWA reads it once, strips it, and only
>   prefills the enrol screen. The QR code is drawn on the device (`uqr`, MIT, no dependencies).
> - **`setup.checklist` has seven steps.** "Receipt header" became **receipt numbering**: a
>   receipt's header is the location and legal name, which cannot be missing, while an outlet with
>   no counter cannot trade. **Books** is added: the generic template ships no chart of accounts,
>   so the step stays open and says sales are recorded and wait as posting exceptions until an
>   accountant-reviewed chart is installed (§2.8). It blocks the ledger, not trading, so activation
>   still gates only on confirmed tax rates.
> - **The generic template** (`general-distribution`) seeds units, two location types, movement
>   reasons, one tax-inclusive RETAIL list in the jurisdiction's currency, tenders, four roles and
>   the receipt default. No catalogue, chart of accounts or tax codes, so it serves any
>   jurisdiction; `tenants.provision` and `applyTemplate` refuse pilot locations for it.
> - **`provisioning.applyTemplate` and `ensureSequenceCounters` are gated.** Before PR D any
>   signed-in user could call them, so a counter user could add the 25-location pilot network to
>   their own company. Applying a template now needs `admin.role.manage` and
>   `admin.location.manage` tenant-wide; ensuring counters needs `admin.location.manage`. The one
>   exception is a tenant that has never had a role (the bootstrap edge, which only the test
>   harness reaches); the apply transaction re-checks it. `applySequenceCounters` now skips any
>   outlet that already has a receipt counter, so a re-apply no longer fails on a branch added
>   through `admin.locations.create`.
> - **Price-list auto-select was already built** (`reconcileDevicePriceList` binds the
>   best-ranked list a device is offered). PR D adds the single-list test that a new business's
>   only list is bound with no one asked.

`provisioning.applyTemplate` changes from `z.literal(...)` to `z.enum(TEMPLATE_IDS)`. Templates
are listed in a registry and are only ever seed data (§2.9). Any check of the form "is this
template X" goes in the template's own module, never in a caller.

### 3.5 Public

`POST /public/demo-requests`, body
`{ name, company, email, phone?, country, outletsBand, message?, website, elapsedMs }`.
`website` is a honeypot field and `elapsedMs` catches forms submitted implausibly fast. Both always
answer `202 { ok: true }`, so a bot learns nothing. Limits are 5 an hour per IP and 200 a day overall
(existing `rate-limit.ts`), and CORS allows only the marketing origin.

---

## 4. Apps

- **`apps/operator`:** Vite, React, TypeScript and a tRPC client, designed for laptops in the
  light SaaS style the founder chose for the back office. A free Render static site with
  `connect-src` limited to the API, `noindex`, and no service worker, so it never runs offline
  with stale tenant state.

  > **As built in PR E.**
  >
  > - **The browser key ceremony is one package**, `@erp/browser-auth`: the non-extractable P-256
  >   key, ES256 signing, DPoP proofs and the PKCE half of the sign-in. The PWA's `webcrypto.ts`
  >   and `dpop.ts` moved there (thin re-exports keep its imports), and its `oidc.ts` delegates to
  >   it. There is one implementation of the thing both apps' security rests on.
  > - **The console speaks tRPC's wire directly** (superjson envelope over `fetch`) rather than
  >   bundling a tRPC client, as the PWA already does. Its types are kept by hand so no server code
  >   enters a browser bundle; the end-to-end test pins them against the real router.
  > - **Sign-in.** A fresh non-extractable key per sign-in, kept in IndexedDB across the trip to the
  >   IdP; the verifier and state in `sessionStorage`; the code exchanged at `POST
  >   /operator/session` with a DPoP proof. The 30-minute token lives in `sessionStorage` (useless
  >   without the key) and there is no refresh. The callback strips the code from the address bar
  >   before anything else runs.
  > - **CORS is per plane.** `OPERATOR_WEB_URL` is the only origin allowed to call `/operator/*`,
  >   and it may call nothing else; `CORS_ORIGINS` (the PWA) may not call `/operator/*`. The API
  >   refuses to start if the console's origin is listed in `CORS_ORIGINS`.
  > - **CSP.** The build writes a `<meta>` policy whose `connect-src` is `'self'` plus the exact
  >   `VITE_API_URL` origin (and refuses a non-https API). Render adds an enforced header policy
  >   for `frame-ancestors 'none'`, bounded to `*.fly.dev`. No fonts, workers, manifest or service
  >   worker; `noindex` by meta, `robots.txt` and `X-Robots-Tag`.
  > - **Screens.** Businesses (status filter, search), New business (one form; the idempotency key
  >   is made once per form, so a retried submit resumes the same tenant), and a business page:
  >   overview, the tax gate naming each unconfirmed rate, Activate behind a confirmation, Suspend
  >   with a required reason, Reactivate, a fresh onboarding link until a device enrols, the
  >   provisioning steps and the operator audit. Tax rates are never confirmed from the console.
  > - **The end-to-end test needs no Docker.** `apps/api/test/support/operator-e2e-stack.ts` runs
  >   the real API server over PGlite with the fake IdP admin, beside the dev IdP, which now serves
  >   both public clients. "Onboard" is the owner's device redeeming the link from Node with its
  >   own key — the same calls the PWA's `/onboard` screen makes. A control port, test-only,
  >   confirms tax rates the way a practitioner would outside the product, so the test shows
  >   activation refused and then allowed. It runs in CI as its own job.
- **`apps/marketing`:** **Astro**, static output and no JavaScript by default. It is for prospects
  on phones over slow connections, so a pre-rendered page beats a React bundle, and it adds no new
  runtime to the product. Free Render static site. No tenant #1 names, figures or photos.

  > **As built in PR F.**
  >
  > - **Migration `0039_demo_requests`.** `platform.demo_request` as designed in §2, OPERATOR-ONLY
  >   (`app_user` holds nothing on it; the conformance test classifies it). The one way in is
  >   `platform.submit_demo_request()`, SECURITY DEFINER and granted to `app_user`, because the
  >   endpoint runs as the ordinary API role with no tenant. `erp_operator` may read leads and
  >   update **only** `status`, `status_changed_at` and `converted_tenant_id`; `erp_jobs` may only
  >   call `platform.purge_demo_requests()`. `operator_audit` gains `subject_lead_id` (not a
  >   foreign key, so the audit outlives a purged lead).
  > - **The limits are in the database, not process memory.** §3.5 said "existing `rate-limit.ts`".
  >   That limiter counts per machine and forgets on restart, so the function enforces 5 an hour
  >   per address hash, 200 a day overall, and one request per (email, company) a day, under an
  >   advisory lock. `/public` is also added to the in-memory limiter's prefixes as a first fence.
  > - **JSON only.** The site sends the form itself, validated first with the API's own schema
  >   (`@erp/contracts/public`), with `elapsedMs` measured by the page. The endpoint has no form
  >   parser: any other content type is a 415 before the route runs.
  > - **A failure to store is a 503**, never a silent success. Every abuse outcome (honeypot, too
  >   fast, duplicate, limited) answers exactly as an accepted request does.
  > - **CORS per plane, again.** `MARKETING_ORIGIN` alone may call `/public/*` and may call nothing
  >   else; the API refuses to start if it is also in `CORS_ORIGINS` or is `OPERATOR_WEB_URL`.
  >   Production refuses `MARKETING_ORIGIN` without an https origin and a pepper of 32+ characters.
  > - **Leads in the console.** A Leads tab (status chips with counts, search), a lead page
  >   (contact, message, follow-up buttons, audit), and **Set up as a business**, which opens New
  >   business prefilled from `leads.convert` and sends `leadId` to `tenants.provision`. The lead
  >   becomes `converted` only when provisioning succeeds, once, and is final; `setStatus` cannot
  >   convert. The jurisdiction is prefilled only when a pack with the lead's country code exists —
  >   a comparison of data, not a branch on a country.
  > - **Retention:** `purge_after` defaults to a year; `leads.purge_expired` runs daily.
  > - **`apps/marketing` is a React + TypeScript app, not Astro** (founder, 11 December 2026):
  >   Vite, React Router, Tailwind v4, shadcn/ui components and TanStack Query — the stack the
  >   team already works in. Four pages (home, demo, thanks, privacy) plus not-found. System fonts,
  >   no third-party requests, no cookies. The page carries a CSP built from `VITE_API_URL`
  >   (`form-action 'none'`, no `'unsafe-inline'`); `infra/render/build-marketing.mjs` refuses a
  >   non-https API and checks the built page for the CSP, inline script or style, and remote
  >   loads. The trade-off against §4's "no JavaScript by default": the site needs JavaScript, so
  >   the form no longer works without it. To keep the first load small, every page but the home
  >   page is its own chunk: ~100 KB gzipped to open the site, and the demo page's ~33 KB (the
  >   form, its schema, React Query) only when a demo link is hovered, focused or opened.
- **PWA:** new screens for `/onboard`, `/invite` and `/sign-in` (if D1 is A), a setup checklist
  on the Back Office home page, a Locations admin screen, QR codes on Devices, and automatic
  selection when a location has exactly one active price list.

## 5. Environment variables

| Variable | Where | Notes |
|---|---|---|
| `IDP_PROVIDER` | API | `zitadel` \| `fake` (`fake` is refused when `NODE_ENV=production`) |
| `ZITADEL_API_URL` | API | Defaults to `OIDC_ISSUER` |
| `ZITADEL_SERVICE_PAT` *or* `ZITADEL_SERVICE_KEY_JSON` | API secret | Production refuses to start if both are missing while `IDP_PROVIDER=zitadel` |
| `ZITADEL_ORG_ID` | API | The organisation new human users are created in |
| ~~`IDP_FLOW_KEY`~~ | — | Not built (D1 = B) |
| ~~`AUTH_UI`~~ | — | Not built (D1 = B) |
| `OPERATOR_SUBJECTS` | API secret | `issuer\|sub,issuer\|sub`; empty means the operator plane is off. The issuer is the subject namespace (`OIDC_SUBJECT_ISSUER ?? OIDC_ISSUER`) |
| `OPERATOR_OIDC_CLIENT_ID` | API secret | The console's own public client at the IdP (PKCE). Required when `OPERATOR_SUBJECTS` is set |
| `OPERATOR_DATABASE_URL` | API | Exists already. The operator router needs it |
| `PUBLIC_WEB_URL` / `OPERATOR_WEB_URL` / `MARKETING_ORIGIN` | API | For links and CORS |
| `DEMO_REQUEST_IP_PEPPER` | API secret | HMAC key for `ip_hash` |
| `VITE_API_URL` | operator, marketing | Same pattern as the PWA |

These go in `infra/env.example`, `infra/fly/secrets.example`, `render.yaml` (two new static
sites) and the POC and production runbooks.

## 6. Build order: one PR each, each one demoable

| PR | Contents | Tests required by §2.7 |
|---|---|---|
| **A** | IdP adapter with Zitadel and fake implementations; `admin.users.create`/`setStatus` lifecycle; `0034` (contact fields, `subject_held_elsewhere`) — **built** | Two-tenant isolation tests on the users list and email; D4 rules 1–2; a test that the same Zitadel user in two tenants never shows up in either tenant's reads |
| **B** | With D1 = B, the in-app routes are not built. Instead: **second factor** — the API reads `amr` and refuses a holder of an `is_sensitive` permission without `mfa`; `0035` adds `device_session.second_factor` so a later grant ends a password-only session at refresh. **Code exchange on the API** — `POST /auth/session` takes `{code, codeVerifier, redirectUri, nonce}`, and the old `{idToken, nonce}` is still accepted for cached bundles; the IdP origin leaves the web CSP. **Custom domain** — `OIDC_SUBJECT_ISSUER`. Also `OIDC_ACCOUNT_URL`, dev IdP `amr`, and runbooks — **built** | Two-tenant test that the second-factor rule is decided per tenant; refusal, audit and refresh revocation, each with a positive control; the code exchange never reaches the IdP for an unenrolled key or an unbound nonce, and never echoes the IdP's body; the conformance test shows the page never connects to the IdP; issuer pinning after a domain move |
| **C** | `0036` (invites, operator audit, registry RLS for a NOBYPASSRLS operator); `/invite` and `/onboard` (API and PWA screens); staff set-up links; tenant suspension enforced; operator sign-in; `tenants.provision` with checkpoints — **built** | One-time invariant under a race; operator routes refuse a tenant token with `403`; tenant routes refuse an operator token; two-tenant invite isolation; provision resumes after an IdP failure; the plane runs under the real `erp_operator` grants |
| **D** | Generic template; locations API and screen; setup checklist; QR codes; price-list auto-select; `0037` (receipt defaults) and `0038` (incremental closure) — **built** | Isolation on `locations.list`, `locations.types` and `setup.checklist`; sync-scope test that a new location reaches the right devices only; closure equivalence with a full rebuild |
| **E** | `apps/operator`; `@erp/browser-auth`; per-plane CORS; Render static site — **built** | Playwright: provision → copy link → onboard → activate, end to end against the real API (PGlite) and the dev IdP; a password-only operator and a non-operator are refused; the console's origin cannot call tenant routes and the PWA's cannot call `/operator/*` |
| **F** | `0039_demo_requests`; `/public/demo-requests`; the console's lead queue; `apps/marketing` — **built** | Honeypot, too-fast, duplicate, per-address and daily limits (in the database); real-role privilege tests; Playwright: the form → the lead in the operator queue → set up as a business converts it; the honeypot; the site's origin cannot call any other plane |

Every PR runs `pnpm lint:money`, `pnpm lint:payroll`, `pnpm typecheck`, `pnpm build` and the
affected Vitest suites. No money or payroll code is touched. The generic template ships **no chart
of accounts** until the ledger engineer has written a generic one, and a tenant on it cannot have
its ledger go live until a qualified accountant has reviewed that chart (§2.8). The setup
checklist shows this as an open **Books** step (PR D).

## 7. Not in scope

Self-serve sign-up with no operator involved (every tenant is still provisioned by us).
Multi-jurisdiction tenants. Billing. A "switch company" picker. A person in two tenants uses two
enrolled devices or two browser profiles, because the tenant comes from the device by design.
