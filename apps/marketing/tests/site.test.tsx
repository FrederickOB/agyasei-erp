import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { lazy, Suspense, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App';
import Counter from '../src/components/bits/counter';
import { ChunkBoundary } from '../src/components/chunk-boundary';
import { DemoRequestError, submitDemoRequest } from '../src/lib/api';
import { countries, demoEndpoint } from '../src/lib/site';
import { DemoPage, validate } from '../src/pages/demo';
import { apiOrigin, siteCsp } from '../csp';

const ENDPOINT = 'https://api.example.test/public/demo-requests';
const GOOD = {
  name: 'Ama Mensah',
  company: 'Mensah Trading',
  email: 'Ama@Example.COM',
  phone: '',
  country: 'GH',
  outletsBand: '2-5',
  message: '',
  website: '',
};

function wrap(ui: ReactNode, path = '/demo') {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function fill(container: HTMLElement, values: Partial<typeof GOOD>) {
  for (const [k, v] of Object.entries(values)) {
    if (k === 'outletsBand') {
      if (v) fireEvent.click(screen.getByRole('radio', { name: v === '2-5' ? '2–5' : v }));
      continue;
    }
    const el = container.querySelector<HTMLInputElement>(`[name="${k}"]`);
    if (!el) throw new Error(`no field ${k}`);
    fireEvent.change(el, { target: { value: v } });
  }
}

describe('the page policy', () => {
  it('lets the page talk to its own files and the API origin, nothing else', () => {
    const csp = siteCsp('https://api.example.test/some/path');
    expect(csp).toContain("connect-src 'self' https://api.example.test;");
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("style-src 'self';");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('*');
  });

  it('connects to nothing remote when no API is configured', () => {
    expect(siteCsp('')).toContain("connect-src 'self';");
  });

  it('refuses a plain-http API unless it is loopback', () => {
    expect(() => apiOrigin('http://api.example.test')).toThrow(/https/);
    expect(apiOrigin('http://127.0.0.1:3001')).toBe('http://127.0.0.1:3001');
    expect(() => apiOrigin('not a url')).toThrow(/absolute/);
  });

  it('posts to the API origin, whatever path VITE_API_URL carries', () => {
    expect(demoEndpoint('https://api.example.test/x/')).toBe(ENDPOINT);
    expect(demoEndpoint('')).toBeNull();
    expect(demoEndpoint(undefined)).toBeNull();
  });
});

describe('the form contract', () => {
  it('normalises with the same schema the API parses with', () => {
    const r = validate({ ...GOOD, country: ' gh ' }, 9000);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body).toMatchObject({ email: 'ama@example.com', country: 'GH', outletsBand: '2-5', elapsedMs: 9000, website: '' });
    expect(r.body.phone).toBeUndefined();
    expect(r.body.message).toBeUndefined();
  });

  it('names each field that needs fixing, in plain words', () => {
    const r = validate({ ...GOOD, name: ' ', email: 'not-an-email', country: '', outletsBand: '' }, 9000);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(Object.keys(r.errors).sort()).toEqual(['country', 'email', 'name', 'outletsBand']);
    expect(r.errors.email).toMatch(/email address/);
  });

  it('lists countries by name and ends with "somewhere else"', () => {
    const list = countries();
    expect(list.find((c) => c.code === 'GH')?.name).toBe('Ghana');
    expect(list.at(-1)).toEqual({ code: 'ZZ', name: 'Somewhere else' });
  });
});

describe('the API client', () => {
  const body = { name: 'A', company: 'B', email: 'a@b.co', country: 'GH', outletsBand: '1' as const, website: '' };

  it('sends JSON without credentials and accepts 202', async () => {
    const fetchFn = vi.fn(async () => new Response('{"ok":true}', { status: 202 }));
    await submitDemoRequest(ENDPOINT, body, fetchFn);
    expect(fetchFn).toHaveBeenCalledWith(ENDPOINT, expect.objectContaining({ method: 'POST', credentials: 'omit' }));
    const init = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  it.each([
    [400, 'invalid'],
    [503, 'unavailable'],
    [429, 'unavailable'],
  ] as const)('maps %i to %s', async (status, kind) => {
    const fetchFn = vi.fn(async () => new Response('{}', { status }));
    await expect(submitDemoRequest(ENDPOINT, body, fetchFn)).rejects.toMatchObject({ kind });
  });

  it('says "offline" when the request never leaves', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const err = await submitDemoRequest(ENDPOINT, body, fetchFn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DemoRequestError);
    expect((err as DemoRequestError).kind).toBe('offline');
  });
});

describe('the demo page', () => {
  function page(fetchImpl: () => Promise<Response>, now = () => 1000) {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
    const view = wrap(
      <Routes>
        <Route path="/demo" element={<DemoPage endpoint={ENDPOINT} now={now} />} />
        <Route path="/thanks" element={<p>thanks page</p>} />
      </Routes>,
    );
    return { spy, view };
  }

  it('says the form is off when the site was built without an API', () => {
    wrap(<DemoPage endpoint={null} />);
    expect(screen.getByTestId('form-off')).toBeTruthy();
    expect((screen.getByRole('button', { name: /send request/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends nothing while a field is wrong, and marks it', async () => {
    const { spy, view } = page(async () => new Response('{}', { status: 202 }));
    fireEvent.click(screen.getByRole('button', { name: /send request/i }));
    expect(await screen.findByText('Please tell us your name.')).toBeTruthy();
    expect(view.container.querySelector('[name="name"]')?.getAttribute('aria-invalid')).toBe('true');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('posts the normalised request with the time the form was open, then thanks the visitor', async () => {
    let t = 1000;
    const { spy, view } = page(async () => new Response('{"ok":true}', { status: 202 }), () => t);
    fill(view.container, GOOD);
    t = 8500;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /send request/i }));
    });
    expect(await screen.findByText('thanks page')).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
    const init = (spy.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string)).toEqual({
      name: 'Ama Mensah',
      company: 'Mensah Trading',
      email: 'ama@example.com',
      country: 'GH',
      outletsBand: '2-5',
      website: '',
      elapsedMs: 7500,
    });
    spy.mockRestore();
  });

  it('sends what is in the hidden field too — the API, not the page, decides', async () => {
    const { spy, view } = page(async () => new Response('{"ok":true}', { status: 202 }));
    fill(view.container, { ...GOOD, website: 'http://spam.example' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /send request/i }));
    });
    await screen.findByText('thanks page');
    const init = (spy.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string).website).toBe('http://spam.example');
    spy.mockRestore();
  });

  it('keeps what was typed and says so when the API is unavailable', async () => {
    const { spy, view } = page(async () => new Response('{"error":"unavailable"}', { status: 503 }));
    fill(view.container, GOOD);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /send request/i }));
    });
    await waitFor(() => expect(screen.getByTestId('form-error').textContent).toMatch(/try again in a few minutes/));
    // The send button unfolds into a retry instead of flying off.
    expect(await screen.findByRole('button', { name: /send failed\. try again/i })).toBeTruthy();
    expect((view.container.querySelector('[name="company"]') as HTMLInputElement).value).toBe('Mensah Trading');
    expect(screen.queryByText('thanks page')).toBeNull();
    spy.mockRestore();
  });
});

describe('routes', () => {
  it.each([
    ['/', /even when the network is down/i],
    ['/thanks', /we have your request/i],
    ['/privacy', /what we collect/i],
    ['/nowhere', /could not find that page/i],
  ])('%s renders', async (path, text) => {
    wrap(<AppRoutes />, path);
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
  });

  it('/demo loads its own chunk, with its own query client', async () => {
    wrap(<AppRoutes />, '/demo');
    expect(await screen.findByRole('heading', { name: 'Ask for a demo' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /send request/i })).toBeTruthy();
  });

  it('a page whose code fails to load says so and offers a reload, instead of a blank page', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Broken = lazy(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module')));
    render(
      <ChunkBoundary resetKey="/demo">
        <Suspense fallback={null}>
          <Broken />
        </Suspense>
      </ChunkBoundary>,
    );
    expect((await screen.findByRole('alert')).textContent).toMatch(/did not load/);
    expect(screen.getByRole('button', { name: /try again/i })).toBeTruthy();
    quiet.mockRestore();
  });
});

describe('the home page sells with what is built', () => {
  it('shows each role in turn, by click and by arrow key, one panel at a time', async () => {
    wrap(<AppRoutes />, '/');
    const owner = await screen.findByRole('tab', { name: 'Owner' });
    expect(owner.getAttribute('aria-selected')).toBe('true');
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(screen.getByRole('tabpanel').textContent).toMatch(/every outlet on one screen/i);

    fireEvent.click(screen.getByRole('tab', { name: 'Counter staff' }));
    expect(screen.getByRole('tab', { name: 'Counter staff' }).getAttribute('aria-selected')).toBe('true');
    expect(owner.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tabpanel').textContent).toMatch(/mobile money/i);

    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Accounts' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(owner.getAttribute('aria-selected')).toBe('true');
  });

  it('answers the cost question without a figure, and the FAQ is reachable from the nav', async () => {
    wrap(<AppRoutes />, '/');
    expect(await screen.findByText(/we give you a price after the demo/i)).toBeTruthy();
    expect(document.getElementById('faq')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Questions' })[0]?.getAttribute('href')).toBe('/#faq');
  });
});

describe('the rolling counter shows money exactly', () => {
  // It reads pesewas as bigint and formats an exact decimal string, never a float.
  it.each([
    [1_842_375n, 'GH₵ 18,423.75'],
    [5n, 'GH₵ 0.05'],
    [100n, 'GH₵ 1.00'],
    [0n, 'GH₵ 0.00'],
    [-123_456n, 'GH₵ -1,234.56'],
    [900_719_925_474_099_312n, 'GH₵ 9,007,199,254,740,993.12'],
  ])('%s pesewas reads as %s', (minor, text) => {
    const { container } = render(<Counter minor={minor} prefix="GH₵ " />);
    expect(container.querySelector('span > span')?.textContent).toBe(text);
  });

  it('rolls to a new amount without losing a pesewa', () => {
    const { container, rerender } = render(<Counter minor={1_842_375n} prefix="GH₵ " />);
    rerender(<Counter minor={1_842_375n + 9_650n} prefix="GH₵ " />);
    expect(container.querySelector('span > span')?.textContent).toBe('GH₵ 18,520.25');
  });
});
