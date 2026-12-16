// @vitest-environment jsdom
/**
 * People: the staff set-up link (D4) in the PWA.
 *
 * A person added with no email of their own gets a one-time set-up link from
 * the server. The token lives only in that answer — the server keeps a hash —
 * so the screen must show it the moment it arrives, and offer a fresh one for
 * anyone who has never signed in. Before this, the answer was thrown away and
 * the person could never set up their sign-in (onboarding drill, step 5).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ApiCallOptions, ApiEndpoint, ApiFetch } from '../src/data/api/client';
import type { AdminUser } from '../src/data/api/admin';
import { mayHaveSetupLink, PeopleAdmin } from '../src/features/admin/Admin';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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

const KOFI = '0190a0b0-0000-7000-8000-0000000000a1';
const AMA = '0190a0b0-0000-7000-8000-0000000000a2';
const OWNER = '0190a0b0-0000-7000-8000-0000000000a3';
const LINK = { url: 'https://pwa.example.test/invite?token=tok-123', expiresAt: '2026-12-23T09:00:00.000Z' };

const person = (over: Partial<AdminUser> & Pick<AdminUser, 'id' | 'displayName'>): AdminUser => ({
  username: over.displayName.toLowerCase(),
  status: 'ACTIVE',
  linkedToIdentityProvider: true,
  subjectRef: 'zitadel-sub',
  email: null,
  phone: null,
  openSessions: 0,
  assignments: [],
  ...over,
});

const PEOPLE = [
  person({ id: KOFI, displayName: 'Kofi' }),
  person({ id: AMA, displayName: 'Ama', email: 'ama@example.test' }),
  person({ id: OWNER, displayName: 'Owner', email: 'owner@example.test', openSessions: 1 }),
];

const answers = {
  'admin.users.list': PEOPLE,
  'admin.roles.list': [],
  'admin.locations.list': [],
};

describe('mayHaveSetupLink', () => {
  it('offers a link only to an active person with a sign-in, no email and no open session', () => {
    const kofi = PEOPLE[0]!;
    expect(mayHaveSetupLink(kofi)).toBe(true);
    expect(mayHaveSetupLink({ ...kofi, email: 'k@example.test' })).toBe(false);
    expect(mayHaveSetupLink({ ...kofi, openSessions: 1 })).toBe(false);
    expect(mayHaveSetupLink({ ...kofi, status: 'SUSPENDED' })).toBe(false);
    expect(mayHaveSetupLink({ ...kofi, linkedToIdentityProvider: false })).toBe(false);
  });
});

describe('PeopleAdmin — the set-up link', () => {
  it('shows the link the server answers when a person is added with no email, and sends no tenant', async () => {
    const api = fakeApi({ ...answers, 'admin.users.create': { userId: KOFI, setupLink: LINK } });
    render(<PeopleAdmin apiOptions={api.options} />);
    await screen.findByText('Kofi');
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'kofi' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' Kofi Test ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    const card = await screen.findByRole('status', { name: 'Set-up link for Kofi Test' });
    expect((within(card).getByLabelText('Link') as HTMLInputElement).value).toBe(LINK.url);
    expect(within(card).getByLabelText('Set-up link QR code for Kofi Test')).toBeTruthy();

    const body = api.sent.find((s) => s.path === 'admin.users.create')!.body!;
    expect(body).toMatchObject({ username: 'kofi', displayName: 'Kofi Test' });
    expect('email' in body).toBe(false);
    expect(Object.keys(body).some((k) => k.toLowerCase().includes('tenant'))).toBe(false);

    fireEvent.click(within(card).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('status', { name: 'Set-up link for Kofi Test' })).toBeNull();
  });

  it('shows no link when the person was given an email: their set-up code goes to their mailbox', async () => {
    const api = fakeApi({ ...answers, 'admin.users.create': { userId: AMA, setupLink: null } });
    render(<PeopleAdmin apiOptions={api.options} />);
    await screen.findByText('Kofi');
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'ama' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ama' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ama@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(api.sent.some((s) => s.path === 'admin.users.create')).toBe(true));
    await waitFor(() => expect(api.sent.filter((s) => s.path === 'admin.users.list').length).toBeGreaterThan(1));
    expect(screen.queryByRole('status', { name: /Set-up link/ })).toBeNull();
  });

  it('offers a new link only on eligible rows, and shows the fresh one for that person', async () => {
    const api = fakeApi({ ...answers, 'admin.users.reissueInvite': { userId: KOFI, setupLink: LINK } });
    render(<PeopleAdmin apiOptions={api.options} />);
    await screen.findByText('Kofi');
    const buttons = screen.getAllByRole('button', { name: 'New set-up link' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);

    const card = await screen.findByRole('status', { name: 'Set-up link for Kofi' });
    expect((within(card).getByLabelText('Link') as HTMLInputElement).value).toBe(LINK.url);
    expect(api.sent.find((s) => s.path === 'admin.users.reissueInvite')!.body).toEqual({ userId: KOFI });
  });
});
