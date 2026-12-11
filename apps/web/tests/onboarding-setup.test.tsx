// @vitest-environment jsdom
/**
 * Onboarding, PR D, in the PWA: the enrolment QR link (`/#enrol=…`), the QR
 * code drawn on this device, the Locations screen and the "Getting set up"
 * checklist on the office home page.
 *
 * The enrol code rides in the URL FRAGMENT so the static host never sees or
 * logs it; it is read once, stripped from the address bar, and only PREFILLS
 * the enrol screen. The checklist is the server's: these tests pin how it is
 * read and worded, and that a session without an admin capability never asks
 * for it (CLAUDE.md §2.9 — gated by capability, not by role name).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ApiCallOptions, ApiEndpoint, ApiFetch } from '../src/data/api/client';
import type { AdminLocation } from '../src/data/api/admin';
import type { PermissionsState } from '../src/data/api/session';
import { mapChecklist } from '../src/data/api/setup';
import { takeEnrolLink } from '../src/data/auth/invite';
import { LocationsAdmin, locationTree } from '../src/features/admin/Admin';
import { SetupChecklist, setupSteps } from '../src/features/office/SetupChecklist';
import { QrCode, qrPath } from '../src/ui/QrCode';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The enrol link
// ---------------------------------------------------------------------------

function at(hash: string, pathname = '/', search = '') {
  const replaced: string[] = [];
  const history = { replaceState: (_d: unknown, _t: string, url?: string | URL | null) => void replaced.push(String(url)) };
  return { loc: { pathname, search, hash }, history, replaced };
}

describe('takeEnrolLink — the scanned QR code', () => {
  it('reads the code from the fragment and strips it, keeping the path and query', () => {
    const { loc, history, replaced } = at('#enrol=ABCD-2345', '/app', '?x=1');
    expect(takeEnrolLink(loc, history)).toBe('ABCD-2345');
    expect(replaced).toEqual(['/app?x=1']);
  });

  it('normalises case and accepts the undashed and percent-encoded forms', () => {
    expect(takeEnrolLink(at('#enrol=abcd-2345').loc)).toBe('ABCD-2345');
    expect(takeEnrolLink(at('#enrol=ABCD2345').loc)).toBe('ABCD2345');
    expect(takeEnrolLink(at('#enrol=ABCD%2D2345').loc)).toBe('ABCD-2345');
  });

  it('strips but refuses anything that is not a code', () => {
    for (const bad of ['#enrol=', '#enrol=<script>', '#enrol=ABCD-23456', '#enrol=%E0%A4%A']) {
      const { loc, history, replaced } = at(bad);
      expect(takeEnrolLink(loc, history)).toBeNull();
      expect(replaced).toHaveLength(1);
    }
  });

  it('leaves any other page alone', () => {
    for (const other of ['', '#', '#top', '#enrolment=ABCD-2345', '#enrol=ABCD-2345&x=1']) {
      const { loc, history, replaced } = at(other);
      expect(takeEnrolLink(loc, history)).toBeNull();
      expect(replaced).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// The QR code
// ---------------------------------------------------------------------------

describe('QrCode — drawn on the device', () => {
  const URL_ = 'https://pwa.example.test/#enrol=ABCD-2345';

  it('is deterministic and carries the four-module quiet zone and a finder pattern', () => {
    const a = qrPath(URL_);
    expect(qrPath(URL_)).toEqual(a);
    expect(a.modules).toBeGreaterThanOrEqual(21 + 8);
    // Nothing dark in the quiet zone: no square starts in the first four rows or columns.
    const squares = [...a.path.matchAll(/M(\d+) (\d+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
    expect(squares.every(([x, y]) => x >= 4 && y >= 4 && x < a.modules - 4 && y < a.modules - 4)).toBe(true);
    // The top-left finder's outer ring is dark: its corners at (4,4) and (10,10).
    const dark = new Set(squares.map(([x, y]) => `${String(x)},${String(y)}`));
    expect(dark.has('4,4') && dark.has('10,4') && dark.has('4,10') && dark.has('10,10')).toBe(true);
    expect(dark.has('5,5')).toBe(false);
  });

  it('renders an SVG with an accessible name and no injected markup', () => {
    render(<QrCode value={URL_} label="Enrolment QR code for ABCD-2345" />);
    const img = screen.getByRole('img', { name: 'Enrolment QR code for ABCD-2345' });
    expect(img.tagName.toLowerCase()).toBe('svg');
    expect(img.querySelectorAll('path')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// A scripted server
// ---------------------------------------------------------------------------

const ENDPOINT: ApiEndpoint = { url: 'http://api.test', bearer: 'dev' };

function fakeApi(answers: Record<string, unknown>) {
  const sent: { path: string; body: Record<string, unknown> | null }[] = [];
  const fetchFn: ApiFetch = (url, init) => {
    const path = new URL(url).pathname.replace('/trpc/', '');
    const raw = typeof init.body === 'string' ? (JSON.parse(init.body) as { json?: Record<string, unknown> }) : null;
    sent.push({ path, body: raw?.json ?? null });
    const answer = answers[path];
    if (answer === undefined) return Promise.reject(new Error('no radio'));
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ result: { data: { json: answer } } }) });
  };
  const options: ApiCallOptions = { endpoint: ENDPOINT, fetchFn };
  return { options, sent };
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

const ROOT = '0190a0b0-0000-7000-8000-000000000001';
const NORTH = '0190a0b0-0000-7000-8000-000000000002';
const ADUM = '0190a0b0-0000-7000-8000-000000000003';
const TRANSIT = '0190a0b0-0000-7000-8000-000000000004';
const BANTAMA = '0190a0b0-0000-7000-8000-000000000005';
const BRANCH_TYPE = '0190a0b0-0000-7000-8000-0000000000b1';

const loc = (id: string, code: string, name: string, kind: string, parentId: string | null, isActive = true): AdminLocation => ({
  id,
  code,
  name,
  kind,
  parentId,
  isActive,
  locationTypeId: kind === 'OUTLET' ? BRANCH_TYPE : null,
});

const NETWORK: AdminLocation[] = [
  loc(ADUM, 'ADM', 'Adum', 'OUTLET', NORTH),
  loc(TRANSIT, 'TRA-ADM', 'Adum — in transit', 'TRANSIT', ADUM),
  loc(NORTH, 'REG-N', 'North', 'GROUP', ROOT),
  loc(ROOT, 'HQ', 'Head office', 'GROUP', null),
  loc(BANTAMA, 'BAN', 'Bantama', 'OUTLET', NORTH, false),
];

describe('locationTree', () => {
  it('orders parents before children, siblings by name, and never shows a transit node', () => {
    expect(locationTree(NETWORK).map((n) => `${'  '.repeat(n.depth)}${n.location.code}`)).toEqual([
      'HQ',
      '  REG-N',
      '    ADM',
      '    BAN',
    ]);
  });

  it('shows a node whose parent is missing at the top rather than dropping it', () => {
    const orphan = loc(BANTAMA, 'BAN', 'Bantama', 'OUTLET', '0190a0b0-0000-7000-8000-00000000dead');
    expect(locationTree([loc(ROOT, 'HQ', 'Head office', 'GROUP', null), orphan]).map((n) => [n.location.code, n.depth])).toEqual([
      ['BAN', 0],
      ['HQ', 0],
    ]);
  });
});

describe('LocationsAdmin', () => {
  const answers = {
    'admin.locations.list': NETWORK.map((l) => ({ ...l, timezone: 'Africa/Accra' })),
    'admin.locations.types': [{ id: BRANCH_TYPE, code: 'BRANCH', name: 'Branch' }],
    'admin.locations.create': { locationId: '0190a0b0-0000-7000-8000-000000000009' },
  };

  it('shows the network with closed locations marked, and only open groups as parents', async () => {
    const api = fakeApi(answers);
    render(<LocationsAdmin apiOptions={api.options} />);
    expect(await screen.findByText('Adum')).toBeTruthy();
    expect(screen.queryByText('Adum — in transit')).toBeNull();
    expect(screen.getByText(/BAN · Selling location · Branch · closed/)).toBeTruthy();
    const inside = screen.getByLabelText('Inside') as HTMLSelectElement;
    expect([...inside.options].map((o) => o.textContent)).toEqual(['Head office (HQ)', 'North (REG-N)']);
  });

  it('adds a location with what was typed — and never a tenant id', async () => {
    const api = fakeApi(answers);
    render(<LocationsAdmin apiOptions={api.options} />);
    await screen.findByText('Adum');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  Kejetia ' } });
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'kej-01' } });
    fireEvent.change(screen.getByLabelText('Inside'), { target: { value: NORTH } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: BRANCH_TYPE } });
    fireEvent.click(screen.getByRole('button', { name: 'Add location' }));
    await waitFor(() => expect(api.sent.some((s) => s.path === 'admin.locations.create')).toBe(true));
    const body = api.sent.find((s) => s.path === 'admin.locations.create')!.body!;
    expect(body).toMatchObject({ name: 'Kejetia', code: 'KEJ-01', kind: 'OUTLET', parentId: NORTH, locationTypeId: BRANCH_TYPE });
    expect(typeof body['idempotencyKey']).toBe('string');
    expect(Object.keys(body).some((k) => k.toLowerCase().includes('tenant'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The setup checklist
// ---------------------------------------------------------------------------

const SERVER_CHECKLIST = {
  tenantStatus: 'provisioning',
  steps: {
    locations: { done: true, outlets: 1 },
    catalogue: { done: false, products: 0, priced: 0 },
    openingStock: { done: false, locationsWithStock: 0 },
    staffAndDevices: { done: true, people: 1, devices: 1, sellingDevices: 1 },
    receiptNumbering: { done: false, missing: [{ id: ADUM, code: 'ADM', name: 'Adum' }] },
    books: { done: false, postableAccounts: 0 },
    goLive: { done: false, ratesInForce: 2, unconfirmedTaxCodes: ['VAT-STD'] },
  },
};

const live = (codes: string[]): PermissionsState => ({
  status: 'live',
  asOfMs: 0,
  snapshot: { userId: 'u', grants: [], codes, locationIds: [ROOT] },
});

describe('the setup checklist', () => {
  it('reads the server’s answer and words every step from it', () => {
    const c = mapChecklist(SERVER_CHECKLIST);
    const steps = setupSteps(c);
    expect(steps.map((s) => [s.id, s.done, s.open])).toEqual([
      ['locations', true, 'locations'],
      ['catalogue', false, 'products'],
      ['openingStock', false, 'opening'],
      ['staffAndDevices', true, 'devices'],
      ['receiptNumbering', false, null],
      ['books', false, null],
      ['goLive', false, null],
    ]);
    expect(steps[0]!.detail).toBe('1 selling location');
    expect(steps[4]!.detail).toContain('Adum (ADM)');
    expect(steps[5]!.detail).toContain('qualified accountant');
    expect(steps[6]!.detail).toContain('VAT-STD');
  });

  it('reads an older API that has no books step', () => {
    const { books: _omit, ...older } = SERVER_CHECKLIST.steps;
    const c = mapChecklist({ ...SERVER_CHECKLIST, steps: older });
    expect(c.books).toBeNull();
    expect(setupSteps(c).map((s) => s.id)).not.toContain('books');
  });

  it('refuses a malformed answer instead of guessing', () => {
    expect(() => mapChecklist({ tenantStatus: 'active', steps: { locations: { done: 'yes' } } })).toThrow();
  });

  it('shows progress and opens the page where a step is done', async () => {
    const api = fakeApi({ 'setup.checklist': SERVER_CHECKLIST });
    const opened: string[] = [];
    render(<SetupChecklist permissions={live(['admin.location.manage'])} apiOptions={api.options} onOpen={(id) => opened.push(id)} />);
    expect(await screen.findByText('2 of 7 done')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('2');
    fireEvent.click(screen.getAllByRole('button', { name: 'Open' })[0]!);
    expect(opened).toEqual(['products']);
  });

  it('is never requested by a session without an admin capability', async () => {
    const api = fakeApi({ 'setup.checklist': SERVER_CHECKLIST });
    const { container } = render(<SetupChecklist permissions={live(['report.location.view'])} apiOptions={api.options} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(api.sent).toEqual([]);
    expect(container.textContent).toBe('');
  });

  it('steps aside once every step is done', async () => {
    const done = structuredClone(SERVER_CHECKLIST) as typeof SERVER_CHECKLIST;
    for (const s of Object.values(done.steps)) (s as { done: boolean }).done = true;
    done.steps.receiptNumbering.missing = [];
    const api = fakeApi({ 'setup.checklist': done });
    const { container } = render(<SetupChecklist permissions={live(['admin.user.manage'])} apiOptions={api.options} />);
    await waitFor(() => expect(api.sent).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe('');
  });
});
