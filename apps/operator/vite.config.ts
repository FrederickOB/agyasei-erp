/// <reference types="vitest" />
/**
 * The operator console's build.
 *
 * - Online only: NO service worker. A console that ran offline would act on
 *   stale tenant state.
 * - The production build carries a Content-Security-Policy <meta> whose
 *   connect-src is exactly 'self' and VITE_API_URL's origin. The static host
 *   adds the header-only directives (frame-ancestors) — render.yaml.
 * - @erp/contracts and @erp/browser-auth resolve to SOURCE, as in the PWA, so
 *   build, tsc and vitest need no prebuilt dist/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig, loadEnv } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The page's policy. With no VITE_API_URL (a workspace-wide `pnpm build`) the
 * page connects to nothing but itself and says it is not configured; the
 * deploy build (infra/render/build-operator.mjs) refuses that case outright.
 */
export function consoleCsp(apiUrl: string): string {
  let api = '';
  if (apiUrl) {
    let u: URL;
    try {
      u = new URL(apiUrl);
    } catch {
      throw new Error(`VITE_API_URL is not an absolute URL: ${apiUrl}`);
    }
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      throw new Error('VITE_API_URL must be https (or a loopback address)');
    }
    api = ` ${u.origin}`;
  }
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${api}`,
    "manifest-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

function cspMeta(apiUrl: string): Plugin {
  return {
    name: 'operator-csp-meta',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<meta charset="UTF-8" />',
        `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${consoleCsp(apiUrl)}" />`,
      );
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, here, 'VITE_');
  const apiUrl = process.env['VITE_API_URL'] ?? env['VITE_API_URL'] ?? '';
  const isVitest = Boolean(process.env['VITEST']);
  return {
    plugins: [react(), ...(isVitest ? [] : [cspMeta(apiUrl)])],
    resolve: {
      alias: {
        '@erp/contracts': path.resolve(here, '../../packages/contracts/src/index.ts'),
        '@erp/browser-auth/webcrypto': path.resolve(here, '../../packages/browser-auth/src/webcrypto.ts'),
        '@erp/browser-auth/dpop': path.resolve(here, '../../packages/browser-auth/src/dpop.ts'),
        '@erp/browser-auth/pkce': path.resolve(here, '../../packages/browser-auth/src/pkce.ts'),
      },
    },
    server: { port: 5174, strictPort: true },
    preview: { port: 5174, strictPort: true, headers: { 'x-robots-tag': 'noindex, nofollow', 'x-frame-options': 'DENY' } },
    build: { sourcemap: false, target: 'es2022' },
    test: {
      environment: 'jsdom',
      include: ['tests/**/*.test.{ts,tsx}'],
    },
  };
});
