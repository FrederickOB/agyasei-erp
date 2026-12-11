# Operator console

The platform team's console for the API's operator plane: provision a business, send its owner
the onboarding link, watch it come online, activate it once its tax rates are confirmed, and
suspend or reactivate it. It also holds the **Leads** queue: demo requests from the marketing site
(`apps/marketing`), which an operator follows up and can turn into a business — New business opens
prefilled, and the lead is marked as that business once provisioning succeeds. Laptop-first,
online only.

It is **not** part of any tenant. It signs in with its own public OIDC client (PKCE), needs a
second factor, and the API re-checks `OPERATOR_SUBJECTS` on every request
(`apps/api/src/operator/`). It cannot confirm a tax rate (`CLAUDE.md` §2.8).

```bash
pnpm dev:operator            # http://localhost:5174, VITE_API_URL from apps/operator/env.example
pnpm --filter @erp/operator test
pnpm --filter @erp/operator e2e   # real API on PGlite + the dev IdP + the built marketing site; no Docker
```

To run it against a local API, switch the operator plane on as `infra/env.example` describes.

Security properties, and where each is enforced:

| Property | Where |
| --- | --- |
| The page connects to the API and nothing else | CSP `<meta>` built from `VITE_API_URL` (`vite.config.ts`) |
| Only this origin may call `/operator/*`, and it may call nothing else | API CORS (`apps/api/src/server.ts`) |
| A copied token is useless | DPoP-bound to a non-extractable key (`@erp/browser-auth`) |
| A forged callback is refused before any request | `state` check (`src/auth.ts`) |
| No offline use on stale state | no service worker, no manifest |
| Not indexed, not framed | `robots.txt`, meta, `X-Robots-Tag`, `frame-ancestors 'none'` (`render.yaml`) |

Deploy: `render.yaml` → `erp-poc-operator`, built by `infra/render/build-operator.mjs`
(`docs/poc-runbook.md` §5d).
