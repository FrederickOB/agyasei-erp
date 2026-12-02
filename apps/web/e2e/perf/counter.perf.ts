/**
 * THE COUNTER, TIMED, AT TENANT SCALE — what a cashier feels, measured in the
 * page against the real wasm SQLite and the real PowerSync worker.
 *
 *   pnpm --filter @erp/web e2e:perf               (builds dist-e2e first)
 *   PERF_CPU=6 E2E_SKIP_BUILD=1 pnpm --filter @erp/web e2e:perf
 *
 * PERF_CPU is a CDP CPU slowdown (default 4x — the usual stand-in for a
 * low-end Android device on a desktop). It slows the page's main thread; it is
 * a comparison tool, not a device simulation, so read results as before/after
 * on the same machine, never as absolute device numbers.
 *
 * PERF_PERSISTENT=1 runs in a real on-disk browser profile. Playwright's
 * default contexts are incognito-like, and Chromium keeps IndexedDB and OPFS
 * in MEMORY there — so a comparison of storage backends, whose difference is
 * largely the cost of reaching the disk, needs this.
 *
 * What is measured, every figure in milliseconds from the page's own clock:
 *   bootToTill     navigation start → the open-till screen ready (includes
 *                  applying the ~9,000-row download in one transaction)
 *   tillToGrid     "Open the till" clicked → all products on screen
 *   tap.*          a product tapped → its card shows it is in the sale, which
 *                  needs the write, the reads that follow it and the render
 *   events.*       Event Timing (the INP measure): the slowest interactions
 *                  while tapping and while typing a search
 *   longTasks.*    main-thread tasks over 50 ms during the tap and type phases
 */
import { chromium, test, expect, type BrowserContext } from '@playwright/test';
import { ApiMock } from '../support/api-mock';
import { defaultProcedures } from '../support/api-fixtures';
import { Device } from '../support/device';
import { PRODUCT_COUNT, tenantScaleFixture } from './tenant-scale';

const CPU = Number(process.env['PERF_CPU'] ?? 4);
const PERSISTENT = process.env['PERF_PERSISTENT'] === '1';
const TAPS = 15;

interface PerfWindow {
  __perf: {
    marks: Record<string, number>;
    events: { name: string; duration: number; start: number }[];
    longtasks: { duration: number; start: number }[];
    pending?: Promise<number>;
  };
}

function summarise(values: readonly number[]): { median: number; p90: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { median: Math.round(at(0.5)), p90: Math.round(at(0.9)), max: Math.round(sorted.at(-1) ?? 0) };
}

test('the counter at tenant scale', async ({ context: ephemeral }, testInfo) => {
  test.setTimeout(600_000);
  const use = testInfo.project.use;
  const context: BrowserContext = PERSISTENT
    ? await chromium.launchPersistentContext(testInfo.outputPath('profile'), {
        ...(use.baseURL === undefined ? {} : { baseURL: use.baseURL }),
        ...(use.viewport === undefined || use.viewport === null ? {} : { viewport: use.viewport }),
        ...(use.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: use.deviceScaleFactor }),
        ...(use.isMobile === undefined ? {} : { isMobile: use.isMobile }),
        ...(use.hasTouch === undefined ? {} : { hasTouch: use.hasTouch }),
        ...(use.userAgent === undefined ? {} : { userAgent: use.userAgent }),
        ...(use.locale === undefined ? {} : { locale: use.locale }),
        ...(use.timezoneId === undefined ? {} : { timezoneId: use.timezoneId }),
        serviceWorkers: 'allow',
      })
    : ephemeral;
  const page = await context.newPage();
  const api = new ApiMock(defaultProcedures());
  await api.install(context);
  await context.addInitScript((fixture) => {
    (window as unknown as Record<string, unknown>)['__erp_e2e_download__'] = fixture;
  }, tenantScaleFixture());

  await context.addInitScript((expected: number) => {
    const w = window as unknown as PerfWindow;
    w.__perf = { marks: {}, events: [], longtasks: [] };
    const marks = w.__perf.marks;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__perf.events.push({ name: e.name, duration: e.duration, start: e.startTime });
    }).observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit);
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__perf.longtasks.push({ duration: e.duration, start: e.startTime });
    }).observe({ type: 'longtask', buffered: true });
    const watches: [string, () => boolean][] = [
      ['tillReady', () => {
        const d = document.querySelector('[aria-label="Open the till"] .till-date');
        return d !== null && (d.textContent ?? '…') !== '…';
      }],
      ['grid', () => document.querySelectorAll('[aria-label="Products"] > li').length >= expected],
    ];
    const observer = new MutationObserver(() => {
      for (const [key, ready] of watches) if (!(key in marks) && ready()) marks[key] = performance.now();
      if (watches.every(([key]) => key in marks)) observer.disconnect();
    });
    document.addEventListener(
      'click',
      (e) => {
        const button = (e.target as Element | null)?.closest('button');
        if (button?.textContent?.includes('Open the till') && !('openTill' in marks)) marks['openTill'] = e.timeStamp;
      },
      true,
    );
    document.addEventListener('DOMContentLoaded', () =>
      observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true }),
    );
  }, PRODUCT_COUNT);

  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });

  const device = new Device(page, api);
  await device.open();
  await device.openTill();
  const grid = page.getByRole('list', { name: 'Products' });
  await expect(grid.getByRole('listitem')).toHaveCount(PRODUCT_COUNT, { timeout: 120_000 });
  await page.waitForTimeout(1_500); // let the post-open reads settle before timing taps

  const marks = await page.evaluate(() => (window as unknown as PerfWindow).__perf.marks);
  const phaseStart = await page.evaluate(() => performance.now());

  // ── TAPS: each a different product, so each one adds a line ──────────────
  const cards = grid.locator('.product-card');
  const taps: number[] = [];
  for (let i = 0; i < TAPS; i += 1) {
    const index = i * 13;
    await page.evaluate((idx) => {
      const w = window as unknown as PerfWindow;
      const card = document.querySelectorAll('[aria-label="Products"] .product-card')[idx] as HTMLElement;
      w.__perf.pending = new Promise<number>((resolve) => {
        let start = 0;
        card.addEventListener('pointerdown', (e) => (start = e.timeStamp), { once: true, capture: true });
        const mo = new MutationObserver(() => {
          if (!card.classList.contains('in-cart')) return;
          mo.disconnect();
          requestAnimationFrame(() => resolve(performance.now() - start));
        });
        mo.observe(card, { attributes: true, attributeFilter: ['class'] });
      });
    }, index);
    await cards.nth(index).click();
    taps.push(await page.evaluate(() => (window as unknown as PerfWindow).__perf.pending!));
  }
  await device.expectCartLines(TAPS);
  const tapEnd = await page.evaluate(() => performance.now());

  // ── TYPING: a human pace into the search ────────────────────────────────
  const search = page.getByRole('searchbox', { name: 'Search products' });
  await search.click();
  await page.keyboard.type('roofing sheet 12', { delay: 90 });
  await expect(grid.getByRole('listitem').first()).toBeVisible();
  await page.waitForTimeout(800);
  const typeEnd = await page.evaluate(() => performance.now());

  const perf = await page.evaluate(() => (window as unknown as PerfWindow).__perf);
  const during = <T extends { start: number }>(xs: readonly T[], from: number, to: number): T[] =>
    xs.filter((x) => x.start >= from && x.start < to);
  const tapEvents = during(perf.events, phaseStart, tapEnd).map((e) => e.duration);
  const typeEvents = during(perf.events, tapEnd, typeEnd).map((e) => e.duration);
  const tapLong = during(perf.longtasks, phaseStart, tapEnd).map((e) => e.duration);
  const typeLong = during(perf.longtasks, tapEnd, typeEnd).map((e) => e.duration);
  const sum = (xs: readonly number[]): number => Math.round(xs.reduce((a, b) => a + b, 0));

  const result = {
    cpuSlowdown: CPU,
    storage: PERSISTENT ? 'disk' : 'memory',
    bootToTill: Math.round(marks['tillReady'] ?? -1),
    tillToGrid: Math.round((marks['grid'] ?? -1) - (marks['openTill'] ?? 0)),
    tap: summarise(taps),
    events: {
      tapWorst: Math.round(Math.max(0, ...tapEvents)),
      typeWorst: Math.round(Math.max(0, ...typeEvents)),
    },
    longTasks: {
      tapCount: tapLong.length,
      tapTotal: sum(tapLong),
      typeCount: typeLong.length,
      typeTotal: sum(typeLong),
    },
  };
  console.log(`PERF ${JSON.stringify(result)}`);
  await testInfo.attach('perf.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  if (PERSISTENT) await context.close();
});
