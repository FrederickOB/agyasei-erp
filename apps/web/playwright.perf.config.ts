/**
 * The counter's performance benchmark — e2e/perf/counter.perf.ts says what it
 * measures and how to read it. Separate from playwright.config.ts on purpose:
 * one worker, one form factor (the tablet the performance budget is set
 * against, landscape), and nothing here is a pass/fail gate.
 *
 *   pnpm --filter @erp/web e2e:perf
 *
 * PERF_DIST serves another build in place of dist-e2e/ (a baseline kept from
 * before a change, say), so two builds are compared on one machine.
 */
import { defineConfig } from '@playwright/test';

const PORT = Number(process.env['E2E_PERF_PORT'] ?? 4183);
const DIST = process.env['PERF_DIST'];
const CHROME = 'Chrome/131.0.0.0';

export default defineConfig({
  testDir: './e2e/perf',
  testMatch: /\.perf\.ts$/,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 600_000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
  outputDir: 'test-results/perf',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    serviceWorkers: 'allow',
    locale: 'en-GB',
    timezoneId: 'UTC',
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1.5,
    isMobile: true,
    hasTouch: true,
    userAgent: `Mozilla/5.0 (Linux; Android 13; SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`,
  },
  webServer: {
    command:
      `pnpm exec vite preview --mode e2e --host 127.0.0.1 --port ${PORT} --strictPort` +
      (DIST === undefined ? '' : ` --outDir "${DIST}"`),
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
