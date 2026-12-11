/**
 * The operator console's end-to-end stack (apps/operator/playwright.config.ts):
 * the REAL API server — identity service, operator plane, CORS, every route —
 * over an in-memory Postgres (PGlite), so the e2e needs no Docker and no
 * network. The OIDC provider is the dev IdP (infra/dev-idp), started beside it.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * TEST ONLY. Refused when NODE_ENV=production. Never bundled: it lives under
 * test/ and is run with tsx. The IdP admin is the in-memory fake; nothing is
 * emailed. The data dies with the process.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Besides the API it opens a CONTROL port on 127.0.0.1 with one route,
 * `POST /confirm-rates`, which records the tax rates in force as confirmed —
 * the step a qualified professional performs outside the product (§2.8) and
 * that the console deliberately cannot. The e2e uses it to show activation
 * refused before and allowed after.
 *
 * Env (defaults in brackets):
 *   E2E_API_PORT [3911]  E2E_CONTROL_PORT [3912]
 *   E2E_IDP_ISSUER [http://127.0.0.1:9411]   the dev IdP
 *   E2E_CONSOLE_ORIGIN [http://127.0.0.1:5184]
 *   E2E_PWA_ORIGIN [http://127.0.0.1:5199]   onboarding links point here
 *   E2E_MARKETING_ORIGIN [http://127.0.0.1:5185]   the demo form posts from here (PR F)
 */
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHlcClock, randomHlcNode } from '@erp/db';
import { seedGhanaJurisdiction } from '@erp/db/seed';
import { createTestDb } from '@erp/db/testing';
import { createMemoryPolicyStore } from '../../src/credit-policy.js';
import { adminRunnerFrom, preTenantRunnerFrom } from '../../src/db.js';
import { identityFromEnv } from '../../src/identity/config.js';
import { createFakeIdp } from '../../src/identity/idp/fake.js';
import { operatorPlaneFromEnv } from '../../src/operator/config.js';
import { publicLeadsFromEnv } from '../../src/public/config.js';
import { buildServer } from '../../src/server.js';

if (process.env['NODE_ENV'] === 'production') {
  process.stderr.write('refusing: the e2e stack never runs with NODE_ENV=production\n');
  process.exit(1);
}

const API_PORT = Number(process.env['E2E_API_PORT'] ?? 3911);
const CONTROL_PORT = Number(process.env['E2E_CONTROL_PORT'] ?? 3912);
const API = `http://127.0.0.1:${API_PORT}`;
const IDP = process.env['E2E_IDP_ISSUER'] ?? 'http://127.0.0.1:9411';
const CONSOLE = process.env['E2E_CONSOLE_ORIGIN'] ?? 'http://127.0.0.1:5184';
const PWA = process.env['E2E_PWA_ORIGIN'] ?? 'http://127.0.0.1:5199';
const MARKETING = process.env['E2E_MARKETING_ORIGIN'] ?? 'http://127.0.0.1:5185';
/** The dev IdP's operator principal (infra/dev-idp USERS). */
const OPERATOR_SUB = 'dev-head_of_operations';

const db = await createTestDb();
await db.asAdmin((tx) => seedGhanaJurisdiction(tx));
const runner = db;
const admin = adminRunnerFrom(db);
const clock = createHlcClock(randomHlcNode());
const idp = createFakeIdp(IDP);

const auth = await identityFromEnv(
  { OIDC_ISSUER: IDP, OIDC_CLIENT_ID: 'erp-pwa-dev', OIDC_ID_TOKEN_ALGS: 'ES256', ERP_PUBLIC_URL: API },
  { runner, preTenant: preTenantRunnerFrom(db), clock, idp },
  { issuer: API, keysFile: join(mkdtempSync(join(tmpdir(), 'erp-op-e2e-')), 'keys.json') },
);

const operator = operatorPlaneFromEnv(
  {
    OPERATOR_SUBJECTS: `${IDP}|${OPERATOR_SUB}`,
    OPERATOR_OIDC_CLIENT_ID: 'erp-operator-dev',
    OPERATOR_WEB_URL: CONSOLE,
    PUBLIC_WEB_URL: PWA,
  },
  { issuer: auth.issuer, signing: auth.signing, oidcConfig: auth.oidcConfig, admin, runner, clock, idp, idpLog: () => undefined },
);
if (!operator) throw new Error('the operator plane did not come up — check the stack configuration');

// The public plane, exactly as main.ts reads it. The dev pepper is fine here.
const publicLeads = publicLeadsFromEnv({ MARKETING_ORIGIN: MARKETING });
if (!publicLeads) throw new Error('the public plane did not come up — check the stack configuration');

const app = await buildServer({
  deps: { runner, admin, clock, policyStore: createMemoryPolicyStore(), idp, idpLog: () => undefined, publicWebUrl: PWA },
  identity: auth.identity,
  operator,
  publicLeads: { ...publicLeads, preTenant: preTenantRunnerFrom(db) },
  publicUrl: API,
  logger: false,
  corsOrigins: [PWA],
});
await app.listen({ port: API_PORT, host: '127.0.0.1' });

const control = createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/confirm-rates') {
    res.writeHead(404).end();
    return;
  }
  db.asAdmin((tx) =>
    tx.query<{ tax_code: string }>(
      `update platform.tax_rate set confirmed_by = 'E2E qualified professional', confirmed_at = transaction_timestamp()
        where upper_inf(effective) and confirmed_by is null returning tax_code`,
    ),
  ).then(
    (r) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ confirmed: r.rows.map((x) => x.tax_code) })),
    (err: unknown) => res.writeHead(500).end(String(err)),
  );
});
control.listen(CONTROL_PORT, '127.0.0.1');

process.stdout.write(`[operator-e2e] API ${API} · control :${CONTROL_PORT} · IdP ${IDP} · console ${CONSOLE}\n`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    control.close();
    void app.close().finally(() => process.exit(0));
  });
}
