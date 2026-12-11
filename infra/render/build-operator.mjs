#!/usr/bin/env node
/**
 * Render static-site build for the OPERATOR CONSOLE (render.yaml: erp-poc-operator).
 *
 * Refuses without VITE_API_URL: the bundle's CSP connect-src is that origin
 * and nothing else (apps/operator/vite.config.ts), so a console built without
 * it could reach no API at all. No service worker, no source maps.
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

const pnpmVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager;
if (!/^pnpm@\d+\.\d+\.\d+$/.test(pnpmVersion ?? '')) fail('package.json packageManager must pin pnpm');
const pnpm = (args) => execFileSync('npx', ['--yes', pnpmVersion, ...args], { cwd: root, stdio: 'inherit', env: { ...process.env, CI: 'true' } });

pnpm(['install', '--frozen-lockfile', '--filter', '@erp/operator...']);
pnpm(['--filter', '@erp/operator', 'run', 'build']);

const dist = join(root, 'apps/operator/dist');
const html = readFileSync(join(dist, 'index.html'), 'utf8');
if (!html.includes(`connect-src 'self' ${new URL(api).origin}`)) fail('the built page does not carry the expected CSP');
(function strip(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) strip(p);
    else if (name.endsWith('.map') || name === 'sw.js') rmSync(p);
  }
})(dist);

process.stdout.write(`operator console built for ${new URL(api).origin}\n`);
