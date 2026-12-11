/**
 * PRODUCTION entry point: `node dist/bin/main.js` (the Fly `api` process).
 * Development keeps `src/dev.ts` (`pnpm --filter @erp/api dev:stack`).
 *
 * Start-up order, each step refusing loudly rather than limping:
 *   1. configuration (zod) — names the bad variable, never prints a value;
 *   2. pools — erp_api through the transaction pooler; the operator plane
 *      only if OPERATOR_DATABASE_URL is set;
 *   3. identity — ES256 signing and lease keys, the OIDC provider
 *      (identity/config.ts); production refuses to start without them and
 *      refuses the HS256 dev secret outright;
 *   4. the migration list this build expects (for /readyz);
 *   5. listen.
 *
 * Shutdown (SIGTERM from Fly on deploy/scale): stop accepting, let in-flight
 * requests finish within SHUTDOWN_GRACE_MS, close the pools, exit 0. An
 * upload cut off mid-batch is safe by construction — every op is idempotent
 * and the device retries the unacknowledged keys.
 */
import { existsSync } from 'node:fs';
import { createHlcClock, MIGRATIONS_DIR, randomHlcNode } from '@erp/db';
import { ConfigError, listMigrationFiles, pgPoolConfig } from '@erp/ops';
import { loadApiConfig } from './config.js';
import { createMemoryPolicyStore } from './credit-policy.js';
import { idpFromEnv } from './identity/idp/config.js';
import { identityFromEnv, type IdentityEnvResult } from './identity/config.js';
import { operatorPlaneFromEnv, publicWebUrlFromEnv } from './operator/config.js';
import { publicLeadsFromEnv } from './public/config.js';
import { productionLoggerOptions } from './logging.js';
import { createPgRunners } from './pg-runner.js';
import { readinessCheck } from './readiness.js';
import { buildServer } from './server.js';
import type { IdpEvent } from './trpc.js';

function fail(message: string): never {
  process.stderr.write(`${JSON.stringify({ level: 'fatal', time: new Date().toISOString(), msg: message })}\n`);
  process.exit(1);
}

let cfg: ReturnType<typeof loadApiConfig>;
try {
  cfg = loadApiConfig(process.env);
} catch (err) {
  if (err instanceof ConfigError) fail(err.message);
  throw err;
}

const runners = createPgRunners(cfg.DATABASE_URL, {
  poolConfig: pgPoolConfig({
    url: cfg.DATABASE_URL,
    sslMode: cfg.sslMode,
    caCert: cfg.caCert,
    max: cfg.DB_POOL_MAX,
    applicationName: 'erp-api',
  }),
  operator: cfg.OPERATOR_DATABASE_URL
    ? pgPoolConfig({
        url: cfg.OPERATOR_DATABASE_URL,
        sslMode: cfg.sslMode,
        caCert: cfg.caCert,
        max: 2,
        applicationName: 'erp-api-operator',
      })
    : 'disabled',
});

// A fresh HLC node per process: two machines never share a node id.
const clock = createHlcClock(randomHlcNode());

// The IdP admin client (identity/idp/config.ts): optional, but refuses to
// start half-configured. Messages name variables, never values.
let idp: ReturnType<typeof idpFromEnv>;
try {
  idp = idpFromEnv(process.env);
} catch (err) {
  fail(`identity provider configuration: ${err instanceof Error ? err.message : 'invalid'}`);
}

let auth: IdentityEnvResult;
try {
  auth = await identityFromEnv(process.env, { runner: runners.runner, preTenant: runners.preTenant, clock, idp });
} catch (err) {
  // The messages name variables, never values (identity/config.ts).
  fail(`identity configuration: ${err instanceof Error ? err.message : 'invalid'}`);
}

// Bundled: dist/bin/main.js → dist/migrations (MIGRATIONS_DIR resolves there
// by itself). From source: packages/db/migrations.
const migrationsDir = cfg.MIGRATIONS_DIR ?? MIGRATIONS_DIR;
if (!existsSync(migrationsDir)) fail(`migrations directory not found: ${migrationsDir}`);
const expected = (await listMigrationFiles(migrationsDir)).map((f) => f.filename);

// Tenant, user id and an outcome only — never an email, a name or a body.
const idpLog = (e: IdpEvent): void => {
  process.stdout.write(`${JSON.stringify({ level: 'info', time: new Date().toISOString(), msg: 'idp', ...e })}\n`);
};

// The operator plane (operator/config.ts): off unless OPERATOR_SUBJECTS names
// someone; refuses to start half-configured.
let operator: ReturnType<typeof operatorPlaneFromEnv>;
try {
  operator = operatorPlaneFromEnv(process.env, {
    issuer: auth.issuer,
    signing: auth.signing,
    oidcConfig: auth.oidcConfig,
    admin: runners.admin,
    runner: runners.runner,
    clock,
    idp,
    idpLog,
    // Outcome and reason code only; the operator's subject on success.
    onEvent: (e) => process.stdout.write(`${JSON.stringify({ level: 'info', time: new Date().toISOString(), msg: 'operator', ...e })}\n`),
  });
} catch (err) {
  fail(`operator plane configuration: ${err instanceof Error ? err.message : 'invalid'}`);
}

// The public plane (public/config.ts): the marketing site's demo form. Off
// unless MARKETING_ORIGIN is set; needs its own secret pepper in production.
let publicLeads: ReturnType<typeof publicLeadsFromEnv>;
try {
  publicLeads = publicLeadsFromEnv(process.env);
} catch (err) {
  fail(`public plane configuration: ${err instanceof Error ? err.message : 'invalid'}`);
}

const app = await buildServer({
  deps: {
    runner: runners.runner,
    admin: runners.admin,
    clock,
    // Q4 seam, unchanged from dev: default UNCONFIRMED → fee accrual fails closed.
    policyStore: createMemoryPolicyStore(),
    idp,
    // Tenant, user id and an outcome only — never an email, a name or a body.
    idpLog,
    publicWebUrl: publicWebUrlFromEnv(process.env),
  },
  identity: auth.identity,
  operator,
  publicLeads: publicLeads
    ? {
        ...publicLeads,
        preTenant: runners.preTenant,
        // An outcome only — never a name, an email, an address or a body.
        onEvent: (e) => process.stdout.write(`${JSON.stringify({ level: 'info', time: new Date().toISOString(), msg: 'public', ...e })}\n`),
      }
    : undefined,
  publicUrl: auth.publicUrl,
  // Undefined whenever NODE_ENV=production: the HS256 dev path does not exist there.
  jwtSecret: auth.devJwtSecret,
  logger: productionLoggerOptions(cfg.LOG_LEVEL),
  bodyLimit: cfg.BODY_LIMIT_BYTES,
  trustProxy: cfg.TRUST_PROXY,
  corsOrigins: cfg.CORS_ORIGINS,
  sync: {
    powersyncUrl: cfg.POWERSYNC_URL,
    tokenTtlSeconds: cfg.POWERSYNC_TOKEN_TTL_SECONDS,
    uploadBodyLimit: cfg.UPLOAD_BODY_LIMIT_BYTES,
  },
  readiness: readinessCheck({ query: (sql) => runners.query(sql), expectedMigrations: expected }),
  rateLimit: {
    prefixes: cfg.RATE_LIMIT_PATHS,
    max: cfg.RATE_LIMIT_MAX,
    windowMs: cfg.RATE_LIMIT_WINDOW_SECONDS * 1000,
  },
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down: draining in-flight requests');
  const force = setTimeout(() => {
    app.log.error('shutdown grace period exceeded; exiting');
    process.exit(1);
  }, cfg.SHUTDOWN_GRACE_MS);
  force.unref();
  try {
    await app.close();
    await runners.close();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  app.log.error({ error: reason instanceof Error ? reason.message.split('\n')[0] : 'non-error rejection' }, 'unhandled rejection');
});

await app.listen({ host: cfg.HOST, port: cfg.PORT });
app.log.info(
  {
    build: cfg.ERP_BUILD,
    migrations_expected: expected.length,
    operator_plane: operator !== undefined,
    operator_db: runners.admin !== undefined,
    token_issuer: auth.issuer,
    oidc: auth.oidcConfigured,
    dev_bearer: auth.devJwtSecret !== undefined,
    tls: cfg.sslMode,
  },
  '@erp/api listening',
);
