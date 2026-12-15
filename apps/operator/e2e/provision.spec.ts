/**
 * provision → copy link → onboard → activate, against the real API (PGlite),
 * the dev IdP, and the built console. playwright.config.ts says how.
 *
 * "Onboard" is the owner's device redeeming the link: a fresh P-256 key,
 * `POST /onboard/enrol` with a DPoP proof — exactly the calls the PWA's
 * /onboard screen makes, done here from Node so this suite does not also
 * have to boot the PWA and its sync worker.
 */
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createDpopProof } from '@erp/browser-auth/dpop';
import { exportPublicJwk, generateDeviceKeyPair } from '@erp/browser-auth/webcrypto';

const API = 'http://127.0.0.1:3911';
const CONTROL = 'http://127.0.0.1:3912';

async function signIn(page: Page, who: RegExp, opts: { passwordOnly?: boolean } = {}) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/127\.0\.0\.1:9411\/authorize/);
  const row = page.getByRole('listitem').filter({ hasText: who });
  await row.getByRole('link', { name: opts.passwordOnly ? 'password only' : who }).click();
}

test('a password alone does not make an operator', async ({ page }) => {
  await signIn(page, /Head of operations/, { passwordOnly: true });
  await expect(page.getByRole('alert')).toContainText(/second factor|not an operator/);
  await expect(page.getByRole('heading', { name: 'Businesses' })).toHaveCount(0);
});

test('someone not on the operator list is refused', async ({ page }) => {
  await signIn(page, /Accounts \(dev\)/);
  await expect(page.getByRole('alert')).toContainText(/not an operator/);
});

test('provision → copy link → onboard → activate', async ({ page }) => {
  await signIn(page, /Head of operations/);
  await expect(page.getByRole('heading', { name: 'Businesses' })).toBeVisible();
  // The code and state are gone from the address bar.
  expect(page.url()).not.toContain('code=');

  // ── provision ────────────────────────────────────────────────────────────
  await page.getByRole('button', { name: '+ New business' }).click();
  await page.getByLabel('Legal name').fill('Bolgatanga Building Supplies Ltd');
  await expect(page.getByLabel('Slug')).toHaveValue('bolgatanga-building-supplies-ltd');
  await page.getByRole('combobox', { name: 'Jurisdiction' }).selectOption('GH');
  await page.getByRole('radio', { name: /General/i }).first().check();
  await page.getByLabel('Time zone').fill('Africa/Accra');
  // Every field sits inside its own card, under its heading. A floated legend
  // once pushed the owner's and device's two-column rows off the card's edge.
  for (const [card, field] of [['The owner', 'Full name'], ['The owner', 'Email'], ['Their first device', 'Device name'], ['Their first device', 'Kind']] as const) {
    const group = page.getByRole('group', { name: card });
    const box = await group.boundingBox();
    const input = await group.getByLabel(field).boundingBox();
    expect(box, card).not.toBeNull();
    expect(input, field).not.toBeNull();
    expect(input!.x, `${field} starts inside ${card}`).toBeGreaterThanOrEqual(box!.x);
    expect(input!.x + input!.width, `${field} ends inside ${card}`).toBeLessThanOrEqual(box!.x + box!.width);
  }
  await page.getByLabel('Full name').fill('Akua Mensah');
  await page.getByLabel('Email').fill('akua@bolga.example.test');
  await page.getByLabel('Branch name').fill('Bolgatanga main');
  await page.getByLabel('Branch code').fill('BOLGA-1');
  await page.getByRole('button', { name: 'Create business' }).click();

  await expect(page.getByRole('heading', { name: /is set up/ })).toBeVisible({ timeout: 30_000 });
  const shown = await page.getByLabel('Onboarding link').inputValue();
  expect(shown).toMatch(/^http:\/\/127\.0\.0\.1:5199\/onboard\?token=/);

  // ── copy link ────────────────────────────────────────────────────────────
  await page.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByRole('button', { name: /Copied/ })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(shown);

  await page.getByRole('button', { name: 'Open the business' }).click();
  await expect(page.getByRole('heading', { name: /Bolgatanga Building Supplies Ltd/ })).toBeVisible();
  await expect(page.getByText('Setting up').first()).toBeVisible();
  // Before onboarding: the link is live and no device is enrolled.
  await expect(page.getByText('Link sent, not used yet').first()).toBeVisible();
  await expect(page.getByText('0 active of 0 enrolled')).toBeVisible();

  // ── onboard (the owner's device redeems the link) ───────────────────────
  const token = new URL(copied).searchParams.get('token');
  expect(token).toBeTruthy();
  const pair = await generateDeviceKeyPair();
  const publicJwk = await exportPublicJwk(pair.publicKey);
  const enrolUrl = `${API}/onboard/enrol`;
  const enrol = await fetch(enrolUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', dpop: await createDpopProof({ privateKey: pair.privateKey, publicJwk }, 'POST', enrolUrl) },
    body: JSON.stringify({ token, publicJwk, idempotencyKey: randomUUID() }),
  });
  expect(enrol.status, await enrol.clone().text()).toBe(200);

  await page.reload();
  await expect(page.getByText('Owner onboarded').first()).toBeVisible();
  await expect(page.getByText(/1 enrolled/)).toBeVisible();
  // Once a device is enrolled the console offers no further link.
  await expect(page.getByRole('button', { name: 'Issue a fresh link' })).toHaveCount(0);

  // ── activate: refused until a professional confirms the tax rates ───────
  const gate = page.getByTestId('tax-gate');
  await expect(gate).toContainText('Waiting on tax rate confirmation');
  await expect(gate).toContainText('confirmed outside this console');
  await expect(page.getByRole('button', { name: 'Activate' })).toBeDisabled();

  const confirmed = await fetch(`${CONTROL}/confirm-rates`, { method: 'POST' });
  expect(confirmed.status).toBe(200);
  await page.reload();
  await expect(page.getByTestId('tax-gate')).toHaveCount(0);
  await page.getByRole('button', { name: 'Activate' }).click();
  await page.getByRole('button', { name: 'Yes, activate' }).click();
  await expect(page.locator('h1 .badge')).toHaveText('Active');
  await expect(page.getByText('tenant.activate', { exact: true })).toBeVisible();

  // ── and it shows as Active in the list ──────────────────────────────────
  await page.getByRole('button', { name: '← Businesses' }).click();
  await page.getByRole('button', { name: 'Active', exact: true }).click();
  await expect(page.getByRole('row', { name: /Bolgatanga Building Supplies Ltd/ })).toBeVisible();
});

test('suspend needs a reason, and reactivate restores the business', async ({ page }) => {
  await signIn(page, /Head of operations/);
  await page.getByRole('searchbox', { name: 'Search businesses' }).fill('bolga');
  await page.getByRole('row', { name: /Bolgatanga Building Supplies Ltd/ }).click();
  await page.getByRole('button', { name: 'Suspend…' }).click();
  await expect(page.getByRole('button', { name: 'Suspend business' })).toBeDisabled();
  await page.getByLabel(/Reason/).fill('Drill: suspension and reactivation');
  await page.getByRole('button', { name: 'Suspend business' }).click();
  await expect(page.locator('h1 .badge')).toHaveText('Suspended');
  await page.getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.locator('h1 .badge')).toHaveText('Active');
});

test('the console’s origin cannot call the tenant API', async ({ page }) => {
  await page.goto('/');
  const outcome = await page.evaluate(async (api) => {
    try {
      await fetch(`${api}/auth/config`);
      return 'reached';
    } catch {
      return 'blocked';
    }
  }, API);
  expect(outcome).toBe('blocked');
});
