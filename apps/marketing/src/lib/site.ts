/**
 * What the site knows at build time. Nothing here is a secret.
 *
 *   VITE_API_URL  the API's origin; the demo form posts to
 *                 <it>/public/demo-requests. Unset → the site still builds (the
 *                 root `pnpm build` must not break) and the form says it is not
 *                 taking requests; infra/render/build-marketing.mjs refuses to
 *                 deploy that.
 *   PRODUCT_NAME  decision D3: one constant until a name is chosen.
 */
declare const __PRODUCT_NAME__: string;

export const PRODUCT_NAME: string = typeof __PRODUCT_NAME__ === 'string' ? __PRODUCT_NAME__ : '[PRODUCT_NAME]';

export function demoEndpoint(apiUrl: string | undefined = import.meta.env.VITE_API_URL as string | undefined): string | null {
  const v = apiUrl?.trim();
  if (!v) return null;
  return `${new URL(v).origin}/public/demo-requests`;
}

/** platform.demo_request.outlets_band (migration 0039). */
export const OUTLET_BANDS: readonly { value: '1' | '2-5' | '6-20' | '21+'; label: string }[] = [
  { value: '1', label: 'One' },
  { value: '2-5', label: '2–5' },
  { value: '6-20', label: '6–20' },
  { value: '21+', label: '21 or more' },
];

// Where the product is built to trade: Africa first. "Somewhere else" is ZZ,
// ISO 3166's user-assigned "unknown". Presentation only — the API accepts any
// two-letter code, and no code changes what the site does.
const CODES = [
  'DZ', 'AO', 'BJ', 'BW', 'BF', 'BI', 'CV', 'CM', 'CF', 'TD', 'KM', 'CG', 'CD', 'CI', 'DJ', 'EG', 'GQ', 'ER', 'SZ', 'ET',
  'GA', 'GM', 'GH', 'GN', 'GW', 'KE', 'LS', 'LR', 'LY', 'MG', 'MW', 'ML', 'MR', 'MU', 'MA', 'MZ', 'NA', 'NE', 'NG', 'RW',
  'ST', 'SN', 'SC', 'SL', 'SO', 'ZA', 'SS', 'SD', 'TZ', 'TG', 'TN', 'UG', 'ZM', 'ZW',
] as const;

export function countries(): readonly { code: string; name: string }[] {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const list = CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return [...list, { code: 'ZZ', name: 'Somewhere else' }];
}
