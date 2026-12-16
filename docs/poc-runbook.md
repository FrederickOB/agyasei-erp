# POC runbook — the whole stack on free tiers, with a demo company

**Owner: the founder.** Written 20 November 2026 for a zero-budget proof of concept; the API moved
from Render to Fly.io on 2 December 2026 (§5). Every step that needs an account or a password is
yours; everything else is in the repository. Render builds the PWA from `main` (`render.yaml`);
Fly builds the API from whatever is checked out where you run `fly deploy`.

> **Demo data only.** No free database here has point-in-time recovery, so this environment
> cannot meet "a sale is never lost" (CLAUDE.md §2.2; 09 §9.5 RPO ≤ 5 min). It must never hold
> tenant #1's real trading. The demo company is never activated: its Ghana tax rates stay
> unconfirmed (§2.8, Q8), and `poc:setup` refuses any database holding an active tenant.

## Deviation record (CLAUDE.md §4)

This environment departs from ADR-0003 A2 (Supabase + Fly.io, London) for one reason: there is no
hosting budget (founder, 20 November 2026). When this was written Fly.io had no free tier for new
accounts, so the API went to Render. Fly has since added a **Free plan** — $5 of usage a month, card
required, personal organisations only (fly.io/pricing, read 2 December 2026) — and Render's free
container was too slow, so the API now runs on Fly. **The production plan is unchanged** —
`docs/production-runbook.md`, `infra/fly/api.toml`, `infra/fly/powersync.toml`, `infra/fly/web.toml`
and the self-hosted PowerSync image are untouched and remain the go-live path. The POC's Fly config
is its own file, `infra/fly/poc-api.toml`.

| Piece                     | Production (ADR-0003 A2)                                 | This POC                                                                     | What is given up                                                                                                     |
| ------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Postgres                  | Supabase London, Small compute, **PITR**                 | Supabase **Free**                                                            | PITR and backups; 500 MB; pauses after 7 idle days                                                                   |
| Sync service              | Self-hosted PowerSync on Fly, rules baked into the image | **PowerSync Cloud Free**                                                     | Rules deployed by paste, not by image; 50 concurrent devices; instance deactivated after 7 days with no device connected |
| API + worker + migrations | Fly: `api` ×2, `worker` ×1, `release_command`            | **One Fly machine** (`combined.js`, shared-cpu-1x, 512 MB), Fly Free plan     | One instance, so a deploy is a short outage; a worker crash restarts the API too; ~$3.70/mo of the free $5           |
| PWA                       | nginx on Fly                                             | **Render static site**                                                       | `release.json` is a build file, not runtime-set                                                                      |
| Region                    | London                                                   | Supabase **Ireland** (`eu-west-1`) · Fly **London** (`lhr`) · Render CDN (PWA) · PowerSync EU | ~10 ms API↔database (London is Fly's nearest region to Ireland); production stays London                              |
| Sign-in                   | Managed OIDC, EU                                         | **Zitadel Cloud Free** (100 daily active users)                              | —                                                                                                                    |

The tenant isolation boundary is the same file in both: `infra/powersync/sync_rules.yaml`, pasted
whole into PowerSync Cloud, plus the same RLS and the same roles.

---

## 0. Before you start

Render builds the PWA from `main`, so what it serves is what has been merged there.

Keep every password, key and connection string in a password manager. None goes into the
repository, a chat, or a shell history (where a command needs one, it is read with `read -rs`).

The hostnames below: the API is `agyasei-api.fly.dev` (the Fly app's name, fixed in
`infra/fly/poc-api.toml`); the PWA is `erp-poc-web-tbqk.onrender.com`. If Render gave the PWA a
different hostname, use that everywhere instead.

## 1. Supabase — the database

1. Use a project in **London** (`eu-west-2`). Note its **project ref** and the database password you

   set at creation (that is the `postgres` user's).
2. **SQL editor** → paste all of `infra/supabase/roles.sql` → Run. It creates the roles and stops

   with an error if any has more privilege than the isolation model allows. (Skip its last comment
    block about `powersync_storage` — PowerSync Cloud keeps its own storage.)
3. **Passwords**, from your Mac — psql hashes them locally, so the plaintext never reaches the server.

   Copy the **Session pooler** host from Supabase's _Connect_ dialog (`aws-…pooler.supabase.com`),
   download the certificate (step 4), then connect as `postgres`:

   ```sh
   read -rs PGPASSWORD && export PGPASSWORD   # the postgres password; nothing is echoed or saved
   psql "host=<pooler-host> port=5432 dbname=postgres user=postgres.<ref> sslmode=verify-full sslrootcert=$HOME/erp-poc/supabase-ca.crt"
   ```

   In psql: `\password erp_api`, `\password erp_jobs`, `\password powersync_repl` — each a new
   password from `openssl rand -hex 32` (hex, because a base64 password's `/`, `+` and `=` break the
   connection URL), kept in your password manager and nowhere else. Then `\q` and `unset PGPASSWORD`.
4. **Database settings → SSL** → download the certificate. Save it outside the repo, e.g.

   `~/erp-poc/supabase-ca.crt`.
5. Your four connection strings (the pooler is IPv4, so Fly and your Mac can both reach it):

| Name                   | User             | Host : port                                       |
| ---------------------- | ---------------- | ------------------------------------------------- |
| `DATABASE_URL`         | `erp_api.<ref>`  | `<pooler-host>:6543` (transaction)                |
| `MIGRATE_DATABASE_URL` | `postgres.<ref>` | `<pooler-host>:5432` (session)                    |
| `JOBS_DATABASE_URL`    | `erp_jobs.<ref>` | `<pooler-host>:5432` (session)                    |
| PowerSync (step 6)     | `powersync_repl` | `db.<ref>.supabase.co:5432` — the **direct** host |

Each is `postgresql://<user>:<password>@<host>:<port>/postgres`, with **no** `sslmode` parameter
(TLS is set by `DATABASE_SSL_MODE=verify-full` and the certificate).

## 2. Zitadel — sign-in

1. **Projects → Create** "ERP POC" → **New application** → type **User Agent**, authentication

   **PKCE**.
    Redirect URI `https://agyasei-erp-web.onrender.com/auth/callback`; post-logout URI
    `https://agyasei-erp-web.onrender.com/`. Note the **Client ID**.
2. **Issuer**: open `https://<your-instance-domain>/.well-known/openid-configuration` and copy

   `issuer` exactly — that string is `OIDC_ISSUER`.
3. **Signing algorithm.** The API accepts ES256 and EdDSA by default (02-security §2.2). Open

   `https://<your-instance-domain>/oauth/v2/keys`: if the active key says `"alg":"ES256"`, you are
    done. If it says `RS256`, either create and activate an **ECDSA P-256 web key** in Zitadel
    (wait 5 minutes after creating it before activating), or — **POC only** — add
    `OIDC_ID_TOKEN_ALGS=RS256` to the API's Fly secrets. That is a deviation from §2.2 and must not
    reach production.
4. **Users →** your user → copy its **User ID**. That is your `sub`, used in step 8.
5. **Sign-in settings** — on the organisation (**Organization → Settings**, or **Default Settings**
   for the instance). The sign-in page is Zitadel's own, hosted at your instance's hostname
   (decision D1); our app never sees a password or a code.
   - **Login behaviour:** username + password **on**; **register** (self-registration) **off**;
     external identity providers **off**; **Force MFA off**. The API enforces the second factor
     itself, per role (next point), so Zitadel needs no blanket rule.
   - **Second factor:** **TOTP** (an authenticator app) on. Leave email and SMS codes off:
     02-security §2.2 names TOTP. The API refuses to sign in anyone who holds a sensitive
     permission — with the shipped roles, **everyone, counter staff included** (they close the
     till) — unless the token says two factors were used. Each person adds an authenticator app
     once, at Zitadel's set-up prompt after their password or at
     `https://<your-instance-domain>/ui/console/users/me`.
   - **Lockout:** maximum password attempts **10** (§2.2).
   - **Branding:** your logo, primary colour and background so the hosted page looks like the app.
   - Set `OIDC_ACCOUNT_URL=https://<your-instance-domain>/ui/console/users/me` on the API (step 5a)
     so the app links people there when it asks for the second step.
   - **Custom domain** (`auth.<product>`): **not on the free plan** — Zitadel Cloud includes one
     from Pro (US$100/month, December 2026). The free plan keeps the instance hostname, branded.
     The code already supports the move: production runbook, "Custom sign-in domain".

Before you enrol a real device: add an authenticator app to **your own** Zitadel user (you will be
the company's owner, which holds every sensitive permission), or your first sign-in is refused.

## 3. Identity keys

From the repository:

```sh
node infra/scripts/gen-identity-keys.mjs signing-2026-11   # → ERP_SIGNING_JWKS
node infra/scripts/gen-identity-keys.mjs lease-2026-11     # → ERP_LEASE_JWKS
```

Each prints one line of JSON — a private key. Put each in your password manager and into the
API's Fly secrets (step 5); don't save it as a file in the repo.

## 4. PowerSync — create the instance (connect it later)

Create a project and an instance in an **EU** region. Copy the **instance URL**
(`https://<id>.powersync.journeyapps.com`) — that is `POWERSYNC_URL` / `VITE_POWERSYNC_URL`. Don't
connect the database yet: its publication is created by the API's first deploy.

## 5. Fly — the API; Render — the app

### 5a. The API on Fly

Once, on your Mac: install `flyctl` (`brew install flyctl`), `fly auth login`, and add a card in the
Fly dashboard — the Free plan requires one. The app `agyasei-api` already exists in your personal
organisation (`fly apps create agyasei-api` if it ever has to be made again).

**Never run `fly launch` in this repository.** It generates an npm Dockerfile, and npm cannot read
the pnpm workspace's `workspace:*` dependencies. The image is `infra/docker/api.Dockerfile`; the
config is `infra/fly/poc-api.toml`.

1. **Secrets.** Write them to a file **outside** the repository, one `NAME=value` per line, then
   import and delete it:

   ```sh
   fly secrets import -a agyasei-api < ~/erp-poc/fly-api.env && rm ~/erp-poc/fly-api.env
   ```

   | Secret                                                      | Value                                                      |
   | ----------------------------------------------------------- | ---------------------------------------------------------- |
   | `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `JOBS_DATABASE_URL` | step 1.5                                                   |
   | `DATABASE_CA_CERT`                                          | **not in this file**: set it from the certificate (below)  |
   | `POWERSYNC_URL`                                             | step 4                                                     |
   | `CORS_ORIGINS`                                              | the PWA's origin, e.g. `https://erp-poc-web-tbqk.onrender.com`  |
   | `ERP_SIGNING_JWKS`, `ERP_LEASE_JWKS`                        | step 3                                                     |
   | `OIDC_ISSUER`, `OIDC_CLIENT_ID`                             | step 2                                                     |
   | `IDP_PROVIDER=zitadel`, `ZITADEL_ORG_ID`, `ZITADEL_SERVICE_PAT` _(optional)_ | step 2: a service account (Organization → Users → **Service Accounts**; Zitadel called them service users) given ORG_USER_MANAGER under the organisation's **Administrators** (formerly Managers); self-registration **off** |
   | `OIDC_ACCOUNT_URL` | step 2.5: `https://<your-instance-domain>/ui/console/users/me` |
   | `JOBS_HEARTBEAT_URL`                                        | step 7.2                                                   |
   | `ALERT_WEBHOOK_URL` _(optional)_                            | step 7.3                                                   |

   `ERP_TOKEN_ISSUER` and `ERP_PUBLIC_URL` are **not** secrets: they are the Fly hostname, set in
   `poc-api.toml`. Don't also set them as secrets — a secret overrides the file.

   The **certificate** goes in straight from the file you saved in step 1.4, never retyped or
   escaped by hand. A copy whose `\n` escapes lost their backslashes, were doubled, or kept only
   the first line fails the release step with `SELF_SIGNED_CERT_IN_CHAIN` (2 December 2026):

   ```sh
   fly secrets set --stage -a agyasei-api DATABASE_CA_CERT=- < ~/erp-poc/supabase-ca.crt
   ```

   **Check:** `fly secrets list -a agyasei-api` shows a digest per secret. `MIGRATE_DATABASE_URL`
   (`postgres.<ref>`) and `JOBS_DATABASE_URL` (`erp_jobs.<ref>`) connect as different users, so
   their digests must differ; the same digest means the same value was pasted twice.

   **Replacing one address later.** Paste it into `read` — nothing is echoed or saved, stray spaces
   are trimmed — and check its shape before it is sent. Stray quotes or a pasted `NAME=` fail the
   worker's start-up check (`must be a postgres:// or postgresql:// URL`) and the machine
   restart-loops until Fly gives up on its health check (2 December 2026):

   ```sh
   read -rs U   # paste, Enter
   case "$U" in
     postgresql://erp_jobs.*@*) printf '%s' "$U" | fly secrets set --stage -a agyasei-api JOBS_DATABASE_URL=- ;;
     *) echo "wrong shape: not sent" ;;
   esac; unset U
   ```

2. **Deploy from a clean checkout of `main`**, never from a working copy: `fly deploy` builds what
   is on disk, uncommitted edits included, and `ERP_BUILD` would still name the last commit. A
   separate worktree keeps your working copy untouched:

   ```sh
   git fetch origin
   git worktree add ~/erp-deploy origin/main      # once; later: cd ~/erp-deploy && git checkout --detach origin/main
   cd ~/erp-deploy
   fly deploy . --config infra/fly/poc-api.toml --dockerfile infra/docker/api.Dockerfile \
     --build-arg ERP_BUILD=$(git rev-parse --short HEAD)
   ```

   Fly builds the image on its own remote builder; Docker isn't needed on your Mac.

   The release step migrates first (on an empty database: creates the schema, converges the grants
   and creates the `powersync` publication). A failed migration fails the deploy before anything
   serves. **Done when** `https://agyasei-api.fly.dev/readyz` answers `{"ready":true}`.

3. **Check the machine:** `fly status -a agyasei-api` shows **one** machine, `shared-cpu-1x`,
   512 MB, in `lhr`. More than one machine costs more than the free $5 — `fly scale count 1` if a
   deploy ever leaves two.

### 5b. Moving an existing Render API to Fly (once, 2 December 2026)

For a POC that already runs on Render. Both APIs can run against the same database for a while:
the migrator and every scheduled job hold Postgres advisory locks, so two workers never run the
same job at once.

1. **Every device synced.** Open the app on each device while online and wait until nothing is
   waiting to upload.
2. **Copy the API's variables** from Render (dashboard → `erp-poc-api` → Environment) into the
   secrets file of §5a.1, **reusing the same `ERP_SIGNING_JWKS` and `ERP_LEASE_JWKS`** so the
   JWKS PowerSync trusts doesn't change. Leave out `ERP_TOKEN_ISSUER` and `ERP_PUBLIC_URL`, and
   `DATABASE_CA_CERT`, which goes in from the certificate file (§5a.1).
3. **Deploy** (§5a.2). The release step finds nothing to migrate. Wait for `/readyz`.
4. **PowerSync:** change Client auth's JWKS URI to `https://agyasei-api.fly.dev/.well-known/jwks.json`
   (step 6.2). Same keys, so tokens already issued keep working.
5. **The PWA:** Render → `erp-poc-web` → Environment → `VITE_API_URL` = `https://agyasei-api.fly.dev`
   → save and redeploy. Devices pick up the new build on their next load.
6. **Devices sign in again.** The token issuer changed from Render's hostname to Fly's, so the
   first request from each device asks for a fresh sign-in.
7. **Suspend** `erp-poc-api` on Render once every device is on the new build (dashboard → Settings
   → Suspend). Re-point UptimeRobot (step 7.1) at the Fly `/readyz`.
8. **Rollback**, if Fly misbehaves: resume `erp-poc-api` on Render, set `VITE_API_URL` back to its
   Render hostname and redeploy the PWA, and point PowerSync's JWKS URI back. Nothing in the
   database changes either way.
9. **After a week** without needing that: delete `erp-poc-api` on Render and remove it from
   `render.yaml`.

### 5c. The app on Render

**New → Blueprint** → connect the GitHub repository. Render reads `render.yaml` and asks for each
value marked `sync: false`. Only the static site `erp-poc-web` is used now; skip or suspend
`erp-poc-api`.

| Variable             | Value                          |
| -------------------- | ------------------------------ |
| `VITE_API_URL`       | `https://agyasei-api.fly.dev`  |
| `VITE_POWERSYNC_URL` | step 4                         |

### 5d. The operator console on Render

The same Blueprint holds `erp-poc-operator`, the operator console (`apps/operator`). It is a
static site with one value, `VITE_API_URL` = `https://agyasei-api.fly.dev`; the build refuses
without it, because the page's CSP lets it connect to that origin and nothing else. There is no
service worker (it never runs offline on stale tenant state), search engines are told not to
index it, and it cannot be framed.

It does nothing until the API's operator plane is on (§8a step 1). `poc-api.toml` already sets
`OPERATOR_WEB_URL = "https://erp-poc-operator.onrender.com"`: the console's redirect URI is that
origin plus `/callback`, and it is the only origin the API lets call `/operator/*`. Do **not**
add it to `CORS_ORIGINS` — the API refuses to start if you do.

### 5e. The marketing site on Render

The Blueprint's `erp-poc-marketing` is the public website (`apps/marketing`, a React app served as
static files): the product's pages and a demo form. Set `VITE_API_URL` =
`https://agyasei-api.fly.dev`; the form posts there, and the page's CSP lets it talk to that origin
alone. `PRODUCT_NAME` is optional (decision D3).

`poc-api.toml` already sets `MARKETING_ORIGIN = "https://erp-poc-marketing.onrender.com"`. The API
then **refuses to start** until it also has the secret pepper:

```bash
fly secrets set --app agyasei-api DEMO_REQUEST_IP_PEPPER="$(openssl rand -base64 48)"
```

To check it: send the form from your phone, then open **Leads** in the operator console (§5d).
A request with the hidden field filled, or sent within three seconds of opening the page, is
thanked but not stored. So is a sixth request in an hour from one address.

## 6. PowerSync — connect, authenticate, deploy the rules (the IPv6 test)

1. **Database connection:** host `db.<ref>.supabase.co`, port `5432`, database `postgres`, user

   `powersync_repl` and its password, SSL **verify-full** (PowerSync already trusts Supabase's CA).
    Press **Test connection**.
    _If this fails, stop here._ A free Supabase project's direct host is IPv6-only; PowerSync
    publishes an IPv6 range, but its docs don't promise this case. The fallback is a different free
    Postgres reachable over IPv4 — a decision to take together, not to improvise.
2. **Client auth:** JWKS URI `https://agyasei-api.fly.dev/.well-known/jwks.json`; audience

   `erp-sync`. If a "Supabase Auth" option is offered, leave it **off**.
3. **Sync rules:** paste the **whole** of `infra/powersync/sync_rules.yaml`, validate, deploy. Do not

   edit it in the dashboard — it is the tenant isolation boundary (03 §3.2), reviewed by two people
    (§3.9). A change is made in the repository and pasted again.
4. **Done when** the instance shows replication active (initial snapshot complete).

## 7. Keep it awake, and know when it breaks

1. **UptimeRobot** (free): an HTTP monitor on `https://agyasei-api.fly.dev/readyz` every

   5 minutes. It tells you when the API is down. (On Render it also kept the container awake; the
    Fly machine never sleeps — `auto_stop_machines = "off"`.)
2. **healthchecks.io** (free): a check with period 5 min, grace 10 min. Add its ping URL to the API's

   Fly secrets as `JOBS_HEARTBEAT_URL`. It is the only thing that notices if the worker dies.
3. _Optional:_ a Slack incoming-webhook URL as `ALERT_WEBHOOK_URL` — the alert body's `text` field

   is Slack's format.
4. **The `keep-poc-awake` workflow** (GitHub Actions, free) checks `/readyz` every 30 minutes and,
   when the repository variable `POC_POWERSYNC_URL` holds the instance URL, PowerSync's liveness
   probe too. It is the only outside check on PowerSync: a deactivated instance (§9) fails it, and
   GitHub emails whoever last changed the workflow's schedule.

## 8. Create the demo company and bring its first device online

From your Mac, in the repository:

```sh
read -rs PGPASS   # the postgres password; nothing is echoed or saved
export MIGRATE_DATABASE_URL="postgresql://postgres.<ref>:$PGPASS@<pooler-host>:5432/postgres"
export DATABASE_CA_CERT_FILE=~/erp-poc/supabase-ca.crt
export OIDC_ISSUER='<exactly as in step 2.2>'
export POC_ADMIN_SUBJECT='<your Zitadel user ID>'
export POC_ADMIN_NAME='<your name>'
pnpm poc:setup
```

It creates **Demo Building Supplies Ltd** (rename with `POC_COMPANY_NAME`): the construction
template, three demo outlets (Main Store, Depot, Roadside Shop), demo prices, the unreviewed draft
chart of accounts, and **you** as its first administrator. It prints a **first-device enrolment
code**, valid for **15 minutes**.

Within those 15 minutes: open `https://erp-poc-web-tbqk.onrender.com` on the laptop or tablet, type the
code under **Enrolment code**, then sign in with your Zitadel account.

- **Missed the 15 minutes?** Run `pnpm poc:setup` again. Until a device has enrolled, the same
founder gets a fresh code and the old one is cancelled. After that it refuses: from then on,
codes come from the app.
- **To show that two companies can't see each other** (Phase 1 acceptance #5), also set
`POC_SECOND_ADMIN_SUBJECT` to a second Zitadel user's ID: a second company, _Second Demo
Traders Ltd_, gets its own founder and code.
- The first device is homed at Main Store by default. `POC_FIRST_DEVICE_AT=head-office` homes it
nowhere instead: it syncs nothing and works online, like a back-office laptop.

Then, in the app, as that administrator: **Devices** → issue codes for each tablet (pick its
outlet; the new tablet can scan the QR code instead of typing); **People** → add staff, linked to
their Zitadel user IDs; load opening stock; trade. **Locations** adds a branch, and the office home
page's **Getting set up** card shows what is still open.

- **Companies created before onboarding PR D** (migration `0037`) have no receipt-number default,
so a branch added from **Locations** gets no counter and cannot number a receipt (the checklist
names it). Run `pnpm poc:setup` once more after deploying: it re-applies the template, which only
adds what is missing — the default included — and changes nothing that exists. A company that
already has a device is reported as "already onboarded", which is expected.

### 8a. The new onboarding flow — drill it by 20 December 2026 (decision D2)

Tenant #1 is onboarded through the owner's link, not `poc:setup`. Drill it here first, end to end,
on a **second** demo company:

1. Do production-runbook §1.9 steps 1–2 against the POC: the operator client at Zitadel (redirect
   URI `https://erp-poc-operator.onrender.com/callback`), and the three operator secrets on Fly.
   `PUBLIC_WEB_URL` and `OPERATOR_WEB_URL` are already in `poc-api.toml`. Deploy the console
   (§5d).
2. Open the console, sign in (password **and** authenticator), **New business**. Use a real
   mailbox you control as the owner's email and `Africa/Accra` as the time zone. To drill the
   generic template and a first branch too, choose **General distribution** and **At their first
   branch** (e.g. "Main Store") — the device is then homed at that branch in step 4 instead of
   head office. Press **Copy link**.
3. Open the invitation email from Zitadel: set a password and add an authenticator app.
4. On a laptop that is **not** enrolled, open the onboarding link → **Set up this device** →
   **Sign in** → choose a PIN. The device is the company's first, homed at head office.
5. Check: the link now answers "already used"; the console's business page shows **Owner
   onboarded** and one enrolled device, and no longer offers a fresh link;
   **People → add** someone with no email returns a set-up link, which opens Zitadel's own page.
6. From the console, **Suspend…** the company (a reason is required): sign-in is refused.
   **Reactivate** it: sign-in works again. **Activate** stays disabled while the console lists
   unconfirmed tax rates — that is the §2.8 gate, and it is closed outside the console.
7. Unset the three operator secrets and redeploy. The console then says the operator plane is off.

If any step fails on the day, fall back to `pnpm poc:setup` (above). It is kept on purpose.

**Drilled 15–16 December 2026** on a demo company ("Nana Bakery", General distribution), API build
`3c2eec8`. Steps 1–6 passed. Step 7 was **deliberately not done**: the operator secrets stay set so
the console can onboard tenant #1. Unset them once it has. What the drill found:

- **Step 2 refused** "the identity provider is not configured on this server (IDP_PROVIDER)": the
  Zitadel admin settings had never been set on Fly. Set `IDP_PROVIDER`, `ZITADEL_ORG_ID`,
  `ZITADEL_SERVICE_PAT` and `OIDC_ACCOUNT_URL` (§5a) before drilling. The console's New
  business form also drew its fields outside their cards (fixed, PR #56).
- **Step 3: no invitation email.** The owner's address already had a verified Zitadel identity, so
  provisioning *linked* to it (`"op":"link","outcome":"existing"`) and sent nothing, by design.
  To see the email, use an address Zitadel has never seen (a `+tag` alias works).
- **Step 4 stuck on "Getting this till ready".** The PowerSync instance had been deactivated for
  inactivity (§9): its hostname no longer resolved, and `ops.js signals` showed no replication slot
  (`replication_slot_missing`, unseen because `ALERT_WEBHOOK_URL` was not set). Deploying its sync
  rules again restarted it at the **same** URL; nothing on Fly or Render changed.
- **Step 5: People → add returned no link.** The server issued it but the screen discarded it.
  Fixed in PR #59: the link shows with a QR code, and **New set-up link** reissues one. The same PR
  turned a duplicate role grant's 500 into a `CONFLICT`.

## 9. Living with the free tiers

- **Weekly:** open the app on at least one device. PowerSync Free deactivates an instance that no
device has connected to for 7 days: its hostname stops resolving, its replication slot is dropped
(`ops.js signals` → `replication_slot_missing`), and every device waits on "Getting this till
ready". **Restart it, don't re-create it:** in the PowerSync dashboard, open the same instance,
check its database connection and client auth (step 6) are still there, paste
`infra/powersync/sync_rules.yaml` from `main`, and deploy. It comes back at the same URL (16
December 2026), so `POWERSYNC_URL` and `VITE_POWERSYNC_URL` stay as they are; then confirm a slot
is back with `fly ssh console -a agyasei-api -C "node dist/bin/ops.js signals"`. Only if the
dashboard no longer lists it, create a new one (step 4 and step 6) and change both URLs. Either way
every device re-syncs in full — not data: buckets are rebuilt from Postgres, and writes go through
the API, never PowerSync. The `keep-poc-awake` workflow probes the instance every 30 minutes when
the repository variable `POC_POWERSYNC_URL` is set, and a failed run emails you; the probe does not
count as activity and will not keep it alive.
- **If PowerSync is removed or disconnected for good,** its replication slot keeps WAL on a small free
disk, and Supabase makes a full database read-only. `ops.sync_health` pages at 256 MB retained
(`SLOT_RETAINED_GIB=0.25`). To release it: SQL editor →
`select slot_name, active from pg_replication_slots;` →
`select pg_drop_replication_slot('<the inactive powersync slot>');`.
- **Fly's Free plan** is $5 of usage a month; the one 512 MB machine is about $3.70 of it. Past
$5, Fly moves the account to Pay As You Go and bills the rest — it does not stop the machine. Look
at the dashboard's usage page monthly, and keep `agyasei-api` the only app with a running machine.
The Free plan is for personal projects: this demo qualifies; tenant #1's real trading would not.
- **Supabase pauses** a free project after 7 days without activity; the worker queries it every
minute, which should count — if the project is ever paused, restore it from the dashboard.

## 10. Taking it down

Delete the Fly app (`fly apps destroy agyasei-api`), the Render services, the PowerSync instance
and the Supabase project. Nothing else holds data. Devices keep their local copy until the app is uninstalled or the site data is cleared.
