/// <reference types="vitest" />
/**
 * The marketing site's build: React + Tailwind, a single-page app.
 *
 * - The production build carries a Content-Security-Policy <meta> whose
 *   connect-src is exactly 'self' and VITE_API_URL's origin; the static host
 *   adds frame-ancestors as a header (render.yaml). Tailwind compiles to a
 *   CSS FILE and Vite emits the app as module FILES, so the policy needs no
 *   'unsafe-inline' for scripts or styles.
 * - PRODUCT_NAME (decision D3) is a build-time constant: the one place the
 *   product's name comes from.
 * - The demo-request contract resolves to SOURCE (@erp/contracts/public): the
 *   form validates with the very schema the API parses with.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig, loadEnv } from 'vite';
import { siteCsp } from './csp';

const here = path.dirname(fileURLToPath(import.meta.url));

function cspMeta(apiUrl: string): Plugin {
  return {
    name: 'marketing-csp-meta',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<meta charset="UTF-8" />',
        `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${siteCsp(apiUrl)}" />`,
      );
    },
  };
}

/** The page title before the app sets its own: the product's name (D3). */
function productTitle(name: string): Plugin {
  return {
    name: 'marketing-product-title',
    transformIndexHtml: (html) => html.replace('%PRODUCT_NAME%', name.replace(/[<>&"]/g, '')),
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, here, ['VITE_', 'PRODUCT_']);
  const apiUrl = process.env['VITE_API_URL'] ?? env['VITE_API_URL'] ?? '';
  const productName = (process.env['PRODUCT_NAME'] ?? env['PRODUCT_NAME'] ?? '').trim() || '[PRODUCT_NAME]';
  const isVitest = Boolean(process.env['VITEST']);
  return {
    plugins: [react(), tailwindcss(), productTitle(productName), ...(isVitest ? [] : [cspMeta(apiUrl)])],
    define: { __PRODUCT_NAME__: JSON.stringify(productName) },
    resolve: {
      alias: {
        '@': path.resolve(here, 'src'),
        '@erp/contracts/public': path.resolve(here, '../../packages/contracts/src/public.ts'),
      },
    },
    // E2E builds into its own folder so a local `pnpm build` is never clobbered.
    build: { sourcemap: false, target: 'es2022', outDir: process.env['MARKETING_OUT_DIR'] ?? 'dist' },
    server: { port: 4321, strictPort: true },
    preview: { port: 4321, strictPort: true, headers: { 'x-frame-options': 'DENY' } },
    test: {
      environment: 'jsdom',
      include: ['tests/**/*.test.{ts,tsx}'],
      setupFiles: ['tests/setup.ts'],
    },
  };
});
