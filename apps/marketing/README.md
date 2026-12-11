# Marketing site

The public website: what the product is, and a **demo-request form** that posts to the API's
`POST /public/demo-requests`. Requests appear under **Leads** in the operator console.

React + TypeScript, built with Vite:

- **React Router** (`BrowserRouter`) — home, demo, thanks, privacy, and a not-found page.
- **Tailwind CSS v4** with **shadcn/ui** components (`src/components/ui`, `components.json`).
- **TanStack Query** — the form's submission is a mutation, never retried on its own.
- The form validates with the API's own schema (`@erp/contracts/public`), so the visitor sees the
  same rules the server applies.

No cookies, no analytics, no third-party requests, system fonts.

**Code splitting.** The home page ships in the entry bundle; every other page is its own chunk
(`src/lib/chunks.ts`, `React.lazy`). The demo page's chunk carries React Query, the schema and the
form controls, and `DemoLink` starts fetching it when a link to it is hovered, focused or touched.
If a chunk fails to load (offline, or a new deploy removed the old file), `ChunkBoundary` offers a
reload instead of a blank page.

```bash
pnpm dev:marketing                    # http://localhost:4321
pnpm --filter @erp/marketing test
VITE_API_URL=https://api.example pnpm --filter @erp/marketing build
```

Build-time env: `VITE_API_URL` (the form's target, and the only origin the page may talk to) and
`PRODUCT_NAME` (decision D3; `[PRODUCT_NAME]` until chosen). Without `VITE_API_URL` the site
still builds, and the form says it is not taking requests. The deploy script refuses that.

To add a shadcn component: `pnpm dlx shadcn@latest add <name>` from this folder. Avoid components
whose scroll lock injects a `<style>` element (Radix Select, Dialog): the page's CSP refuses it.
Prefer the native `<select>` (`native-select.tsx`).

| Property | Where |
| --- | --- |
| The page talks to the API origin alone | CSP `<meta>` from `VITE_API_URL` (`csp.ts`); header in `render.yaml` |
| No inline script or style, nothing remote | Vite emits files only; checked by `infra/render/build-marketing.mjs` |
| This origin may call `/public/*` and nothing else | API CORS (`apps/api/src/server.ts`) |
| Abuse limits hold across machines and restarts | `platform.submit_demo_request()` (`0039`) |
| The visitor's address is never stored | HMAC with `DEMO_REQUEST_IP_PEPPER` (`apps/api/src/public/demo-requests.ts`) |
| No tenant #1 names, figures or photos | content review (`docs/proposals/onboarding-iam-operator.md` §4) |

Deploy: `render.yaml` → `erp-poc-marketing`, a single-page app with every path rewritten to
`index.html` (`docs/poc-runbook.md` §5e).
