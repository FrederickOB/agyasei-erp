/**
 * Invite links (PR C, docs/proposals/onboarding-iam-operator.md §3.2).
 *
 *   /onboard?token=…   the owner's link: enrols this device as the business's
 *                      first (DeviceAuth.enrolByInvite), then the owner signs
 *                      in on the identity provider's hosted page as usual.
 *   /invite?token=…    a staff set-up link, for a person with no email of
 *                      their own: the API hands back the identity provider's
 *                      own set-up page, where they choose a password and add
 *                      an authenticator. Nothing typed there passes through
 *                      this app or the API.
 *
 * The token is read once from the address bar and the URL is replaced, so it
 * does not linger in the history or a screenshot of the address bar.
 */
import { inviteAcceptResponse, inviteInspectResponse, type InviteInspectResponse } from '@erp/contracts';
import { AuthError } from './device-auth';
import { fetchAuthConfig } from './oidc';

export const ONBOARD_PATH = '/onboard';
export const INVITE_PATH = '/invite';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface InviteLink {
  readonly kind: 'onboard' | 'invite';
  readonly token: string;
}

/** Read an invite link from the address bar, if this page is one, and strip the token from it. */
export function takeInviteLink(loc: Pick<Location, 'pathname' | 'search'>, history?: Pick<History, 'replaceState'>): InviteLink | null {
  const kind = loc.pathname === ONBOARD_PATH ? 'onboard' : loc.pathname === INVITE_PATH ? 'invite' : null;
  if (!kind) return null;
  const token = new URLSearchParams(loc.search).get('token') ?? '';
  history?.replaceState(null, '', loc.pathname);
  return TOKEN_RE.test(token) ? { kind, token } : { kind, token: '' };
}

const ENROL_HASH_RE = /^#enrol=([^&]*)$/;
const ENROL_CODE_RE = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/;

/**
 * A scanned enrolment QR code opens `/#enrol=XXXX-XXXX` (admin.devices.
 * issueCode's `enrolUrl`). The code rides in the FRAGMENT, which no browser
 * sends to a server. Read it once and strip it from the address bar, so it is
 * not left in history or on screen. Returns the code to PREFILL — the person
 * still presses "Set up" — or null when this page is not such a link.
 */
export function takeEnrolLink(
  loc: Pick<Location, 'pathname' | 'search' | 'hash'>,
  history?: Pick<History, 'replaceState'>,
): string | null {
  const m = ENROL_HASH_RE.exec(loc.hash);
  if (!m) return null;
  history?.replaceState(null, '', `${loc.pathname}${loc.search}`);
  let code: string;
  try {
    code = decodeURIComponent(m[1] ?? '').trim().toUpperCase();
  } catch {
    return null;
  }
  return ENROL_CODE_RE.test(code) ? code : null;
}

async function post(apiUrl: string, path: string, body: unknown, fetchFn: typeof fetch): Promise<Record<string, unknown>> {
  const res = await fetchFn(`${apiUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new AuthError(String(json['error'] ?? `http_${res.status}`), String(json['message'] ?? 'the link was refused'));
  return json;
}

/** What the link is for — before anyone commits to anything. */
export async function inspectInvite(apiUrl: string, token: string, fetchFn: typeof fetch = fetch): Promise<InviteInspectResponse> {
  return inviteInspectResponse.parse(await post(apiUrl, '/invite/inspect', { token }, fetchFn));
}

/**
 * Claim a staff link and get the identity provider's set-up page. The URL is
 * followed only if it is on the configured identity provider's own origin —
 * this page never navigates anywhere the API merely names.
 */
export async function acceptInvite(apiUrl: string, token: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const { setupUrl } = inviteAcceptResponse.parse(await post(apiUrl, '/invite/accept', { token }, fetchFn));
  const config = await fetchAuthConfig(apiUrl, fetchFn);
  if (!config || new URL(setupUrl).origin !== new URL(config.issuer).origin) {
    throw new AuthError('setup_url_untrusted', 'the set-up page is not on this business’s sign-in service');
  }
  return setupUrl;
}
