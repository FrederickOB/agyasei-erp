#!/usr/bin/env node
/**
 * Render static-site build for the MARKETING SITE (render.yaml: erp-poc-marketing).
 *
 * Refuses without an https VITE_API_URL: the demo form posts there and the
 * page's CSP names that origin and nothing else (apps/marketing/csp.ts).
 * After building it checks the page: the CSP is present and names the API,
 * no inline <script> or <style> crept in, nothing loads from elsewhere, and
 * the app bundle carries the demo endpoint.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

function fail(msg) {
  process.stderr.write(`refusing: ${msg}\n`);
  process.exit(1);
}

const api = process.env.VITE_API_URL ?? '';
if (!api) fail('VITE_API_URL is required (set it on the static site — docs/poc-runbook.md)');
if (!api.startsWith('https://')) fail('VITE_API_URL must be https');
const origin = new URL(api).origin;

const pnpmVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager;
if (!/^pnpm@\d+\.\d+\.\d+$/.test(pnpmVersion ?? '')) fail('package.json packageManager must pin pnpm');
const pnpm = (args) =>
  execFileSync('npx', ['--yes', pnpmVersion, ...args], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, CI: 'true', MARKETING_OUT_DIR: 'dist' },
  });

pnpm(['install', '--frozen-lockfile', '--filter', '@erp/marketing...']);
pnpm(['--filter', '@erp/marketing', 'run', 'build']);

const dist = join(root, 'apps/marketing/dist');
const pages = [];
const scripts = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name.endsWith('.map')) rmSync(p);
    else if (name.endsWith('.html')) pages.push(p);
    else if (name.endsWith('.js')) scripts.push(p);
  }
})(dist);
if (pages.length === 0) fail('no page was built');

for (const page of pages) {
  const html = readFileSync(page, 'utf8');
  const rel = page.slice(dist.length);
  if (!html.includes(`connect-src 'self' ${origin};`) || !html.includes("form-action 'none'")) fail(`${rel} does not carry the expected CSP`);
  if (html.includes('unsafe-inline') || html.includes('unsafe-eval')) fail(`${rel} relaxes the CSP`);
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) fail(`${rel} has an inline <script>`);
  if (/<style[\s>]/i.test(html) || /\sstyle="/i.test(html)) fail(`${rel} has inline styles`);
  if (/(?:src|href)="(?:https?:)?\/\//i.test(html)) fail(`${rel} loads something from another origin`);
}
if (!scripts.some((f) => readFileSync(f, 'utf8').includes(origin))) fail('the app bundle does not carry the API origin');

process.stdout.write(`marketing site built for ${origin}\n`);
