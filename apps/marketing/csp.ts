/**
 * The page's Content-Security-Policy, built at build time from VITE_API_URL
 * (vite.config.ts puts it in a <meta>). Kept apart from the Vite config so
 * tests can import it without loading Vite.
 */
/** The API origin, or '' when unset. https only, except loopback for local runs. */
export function apiOrigin(apiUrl: string): string {
  if (!apiUrl) return '';
  let u: URL;
  try {
    u = new URL(apiUrl);
  } catch {
    throw new Error(`VITE_API_URL is not an absolute URL: ${apiUrl}`);
  }
  if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
    throw new Error('VITE_API_URL must be https (or a loopback address)');
  }
  return u.origin;
}

/** The page may talk to its own files and the API origin, nothing else. */
export function siteCsp(apiUrl: string): string {
  const api = apiOrigin(apiUrl);
  const remote = api ? ` ${api}` : '';
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${remote}`,
    "manifest-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
