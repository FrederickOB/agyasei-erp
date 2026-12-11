/**
 * PR F end to end: the marketing site's demo form → the operator's lead queue
 * → "Set up as a business" → the lead becomes that business.
 *
 * The marketing site is the real production build (apps/marketing, React),
 * with its CSP, served for the same API the console talks to.
 * playwright.config.ts says how.
 */
import { expect, test, type Page } from '@playwright/test';

const SITE = 'http://127.0.0.1:5185';
const API = 'http://127.0.0.1:3911';

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/127\.0\.0\.1:9411\/authorize/);
  await page.getByRole('listitem').filter({ hasText: /Head of operations/ }).getByRole('link', { name: /Head of operations/ }).click();
  await expect(page.getByRole('heading', { name: 'Businesses' })).toBeVisible();
}

async function fillDemoForm(page: Page, company: string) {
  await page.getByLabel('Your name').fill('Esi Quansah');
  await page.getByLabel('Business name').fill(company);
  await page.getByLabel('Email').fill(`esi@${company.toLowerCase().replace(/[^a-z]+/g, '')}.example.test`);
  await page.getByRole('combobox', { name: 'Where is your business?' }).selectOption('GH');
  await page.getByRole('radio', { name: '6–20' }).check();
  await page.getByLabel(/Anything we should know/).fill('Nine depots, mostly roofing sheets.');
}

async function openLeads(page: Page) {
  await page.getByRole('link', { name: 'Leads' }).click();
  await expect(page.getByRole('heading', { name: 'Leads' })).toBeVisible();
}

test('the demo form → the lead queue → set up as a business', async ({ page }) => {
  // ── a prospect asks for a demo ──────────────────────────────────────────
  await page.goto(`${SITE}/demo`);
  await fillDemoForm(page, 'Cape Coast Roofing Ltd');
  // A person takes longer than three seconds; the page measures it.
  await page.waitForTimeout(3200);
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page).toHaveURL(`${SITE}/thanks`);
  await expect(page.getByRole('heading', { name: /we have your request/ })).toBeVisible();

  // ── it is in the operator's queue ───────────────────────────────────────
  await signIn(page);
  await openLeads(page);
  const row = page.getByRole('row', { name: /Cape Coast Roofing Ltd/ });
  await expect(row).toBeVisible();
  await expect(row).toContainText('New');
  await row.click();
  await expect(page.getByTestId('lead-message')).toHaveText('Nine depots, mostly roofing sheets.');

  await page.getByRole('button', { name: 'Mark contacted' }).click();
  await expect(page.locator('h1 .badge')).toHaveText('Contacted');
  await expect(page.getByText('lead.set_status', { exact: true })).toBeVisible();

  // ── set it up as a business: the form starts from the lead ──────────────
  await page.getByRole('button', { name: 'Set up as a business' }).click();
  await expect(page.getByTestId('from-lead')).toContainText('Prefilled from Cape Coast Roofing Ltd');
  await expect(page.getByLabel('Legal name')).toHaveValue('Cape Coast Roofing Ltd');
  await expect(page.getByLabel('Full name')).toHaveValue('Esi Quansah');
  await expect(page.getByRole('combobox', { name: 'Jurisdiction' })).toHaveValue('GH');
  await page.getByRole('radio', { name: /General/i }).first().check();
  await page.getByLabel('Time zone').fill('Africa/Accra');
  await page.getByLabel('Branch name').fill('Cape Coast depot');
  await page.getByRole('button', { name: 'Create business' }).click();
  await expect(page.getByRole('heading', { name: /is set up/ })).toBeVisible({ timeout: 30_000 });

  // ── the lead now names that business, and its status is final ──────────
  await openLeads(page);
  await page.getByRole('button', { name: /^Became a business/ }).click();
  await page.getByRole('row', { name: /Cape Coast Roofing Ltd/ }).click();
  await expect(page.locator('h1 .badge')).toHaveText('Became a business');
  await expect(page.getByRole('button', { name: /^Mark/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open the business' }).click();
  await expect(page.getByRole('heading', { name: /Cape Coast Roofing Ltd/ })).toBeVisible();
});

test('a bot that fills the hidden field is thanked, and nothing reaches the queue', async ({ page }) => {
  await page.goto(`${SITE}/demo`);
  await fillDemoForm(page, 'Spam Bot Trading');
  await page.locator('input[name="website"]').fill('http://spam.example', { force: true });
  await page.waitForTimeout(3200);
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page).toHaveURL(`${SITE}/thanks`);

  await signIn(page);
  await openLeads(page);
  await page.getByRole('searchbox', { name: 'Search leads' }).fill('Spam Bot');
  await expect(page.getByText('No demo requests match.')).toBeVisible();
});

test('the marketing site reaches the demo endpoint and nothing else', async ({ page }) => {
  await page.goto(`${SITE}/`);
  const outcome = await page.evaluate(async (api) => {
    const tryFetch = async (url: string) => {
      try {
        const r = await fetch(url);
        return r.status;
      } catch {
        return 'blocked';
      }
    };
    return {
      // CORS: the API grants this origin /public/* alone.
      tenantApi: await tryFetch(`${api}/auth/config`),
      operatorApi: await tryFetch(`${api}/operator/config`),
      // CSP: no other origin at all.
      elsewhere: await tryFetch('http://127.0.0.1:5184/'),
    };
  }, API);
  expect(outcome).toEqual({ tenantApi: 'blocked', operatorApi: 'blocked', elsewhere: 'blocked' });
});
