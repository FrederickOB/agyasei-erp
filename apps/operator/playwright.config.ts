/**
 * The operator console end to end: provision → copy link → onboard → activate.
 *
 * Four servers, all local, no Docker:
 *   - the dev IdP (infra/dev-idp) — a real authorization-code + PKCE round trip
 *   - the REAL API over PGlite (apps/api/test/support/operator-e2e-stack.ts),
 *     with the fake IdP admin and a control port that confirms tax rates
 *   - this console, built for that API and served by `vite preview`
 *   - the marketing site (apps/marketing), built for that API and served by
 *     `vite preview` — its demo form feeds the console's lead queue
 *
 *   pnpm --filter @erp/operator e2e
 */
import { defineConfig } from '@playwright/test';

const CI = Boolean(process.env['CI']);
const CONSOLE = 5184;
const API = 3911;
const IDP = 9411;
const MARKETING = 5185;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  // One PGlite: the specs share it and run in order.
  workers: 1,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: `http://127.0.0.1:${CONSOLE}`,
    viewport: { width: 1366, height: 860 },
    locale: 'en-GB',
    timezoneId: 'Africa/Accra',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    permissions: ['clipboard-read', 'clipboard-write'],
  },
  webServer: [
    {
      command: 'node ../../infra/dev-idp/server.mjs',
      url: `http://127.0.0.1:${IDP}/.well-known/openid-configuration`,
      env: {
        DEV_IDP_PORT: String(IDP),
        DEV_IDP_ISSUER: `http://127.0.0.1:${IDP}`,
        DEV_IDP_CLIENT_ID: 'erp-operator-dev,erp-pwa-dev',
        DEV_IDP_REDIRECTS: `http://127.0.0.1:${CONSOLE}/callback`,
      },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: 'pnpm --filter @erp/api exec tsx test/support/operator-e2e-stack.ts',
      url: `http://127.0.0.1:${API}/healthz`,
      env: {
        E2E_API_PORT: String(API),
        E2E_CONTROL_PORT: String(API + 1),
        E2E_IDP_ISSUER: `http://127.0.0.1:${IDP}`,
        E2E_CONSOLE_ORIGIN: `http://127.0.0.1:${CONSOLE}`,
        E2E_MARKETING_ORIGIN: `http://127.0.0.1:${MARKETING}`,
      },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `pnpm exec vite build --outDir dist-e2e --emptyOutDir && pnpm exec vite preview --outDir dist-e2e --host 127.0.0.1 --port ${CONSOLE} --strictPort`,
      url: `http://127.0.0.1:${CONSOLE}/`,
      env: { VITE_API_URL: `http://127.0.0.1:${API}` },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `pnpm --filter @erp/marketing exec vite build && pnpm --filter @erp/marketing exec vite preview --host 127.0.0.1 --port ${MARKETING} --strictPort`,
      url: `http://127.0.0.1:${MARKETING}/`,
      env: { VITE_API_URL: `http://127.0.0.1:${API}`, MARKETING_OUT_DIR: 'dist-e2e' },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
