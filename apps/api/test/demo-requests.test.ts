/**
 * PR F: POST /public/demo-requests — the marketing site's demo form.
 *
 * 1. A real request is stored, normalised, with the address only as
 *    HMAC(pepper, address). JSON → 202; any other content type → 415.
 * 2. ABUSE: the honeypot, a form filled too fast, a duplicate, and the
 *    database's own limits (5 an hour per address, 200 a day) all answer
 *    exactly as a success does — and store nothing. Invalid input is a 400
 *    and stores nothing.
 * 3. PLANES: only the marketing origin may call /public/*, and it may call
 *    nothing else. The API refuses to start with the marketing origin listed
 *    among the PWA's or as the console's.
 * 4. PRIVILEGES (real roles, converged grants): app_user cannot read a lead —
 *    so no tenant request can — and reaches the table only through
 *    platform.submit_demo_request(); erp_operator reads leads and moves only
 *    their status; erp_jobs only purges.
 * 5. RETENTION: leads.purge_expired deletes what has passed purge_after.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@erp/db';
import { grantsSql, leadPurgeJob, type JobContext } from '@erp/ops';
import type { DemoRequestOutcome } from '../src/public/demo-requests.js';
import { publicLeadsFromEnv } from '../src/public/config.js';
import { buildServer } from '../src/server.js';
import { createIdentityRig, type IdentityRig } from './identity-harness.js';

const MARKETING = 'https://www.example.test';
const PWA = 'https://app.example.test';
const PEPPER = 'test-pepper-0123456789-0123456789-abcdef';

const events: DemoRequestOutcome[] = [];
let rig: IdentityRig;

beforeAll(async () => {
  rig = await createIdentityRig({}, {}, {
    corsOrigins: [PWA],
    publicLeads: { marketingOrigin: MARKETING, ipPepper: PEPPER, onEvent: (e) => events.push(e.outcome) },
  });
});
afterAll(async () => {
  await rig?.close();
});

let ipN = 0;
const nextIp = (): string => `10.88.${Math.floor(ipN / 200)}.${(ipN++ % 200) + 1}`;

function body(over: Record<string, unknown> = {}) {
  const tag = uuidv7().slice(-10);
  return {
    name: 'Kofi Boateng',
    company: `Boateng Hardware ${tag}`,
    email: `Kofi.${tag}@Example.com`,
    country: 'gh',
    outletsBand: '2-5',
    message: 'We run three branches and want to see stock transfers.',
    website: '',
    elapsedMs: 9000,
    ...over,
  };
}

async function submitJson(payload: unknown, remoteAddress = nextIp(), origin: string | null = MARKETING) {
  const res = await rig.app.inject({
    method: 'POST',
    url: '/public/demo-requests',
    remoteAddress,
    headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    payload: JSON.stringify(payload),
  });
  return { status: res.statusCode, headers: res.headers, body: res.body ? (res.json() as Record<string, unknown>) : {}, outcome: events.at(-1) };
}

async function submitForm(fields: Record<string, string>, remoteAddress = nextIp()) {
  const res = await rig.app.inject({
    method: 'POST',
    url: '/public/demo-requests',
    remoteAddress,
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: MARKETING },
    payload: new URLSearchParams(fields).toString(),
  });
  return { status: res.statusCode, outcome: events.at(-1) };
}

async function leadsByCompany(company: string) {
  return rig.h.db.asAdmin(async (tx) => {
    const r = await tx.query<Record<string, unknown>>(
      `select name, company, email, phone, country_code, outlets_band, message, source, status, ip_hash, purge_after::text
         from platform.demo_request where company = $1`,
      [company],
    );
    return r.rows;
  });
}

// ===========================================================================

describe('a real request', () => {
  it('is stored, normalised, with the address only as an HMAC — and answers 202', async () => {
    const b = body({ phone: ' +233 24 000 0000 ' });
    const addr = nextIp();
    const r = await submitJson(b, addr);
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ ok: true });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.outcome).toBe('accepted');
    const [row] = await leadsByCompany(b.company);
    expect(row).toMatchObject({
      name: 'Kofi Boateng',
      email: (b.email as string).toLowerCase(),
      phone: '+233 24 000 0000',
      country_code: 'GH',
      outlets_band: '2-5',
      source: 'marketing',
      status: 'new',
    });
    const hash = Buffer.from(row!['ip_hash'] as Uint8Array);
    expect(hash.equals(createHmac('sha256', PEPPER).update(addr).digest())).toBe(true);
    expect(hash.toString('utf8')).not.toContain(addr);
    // Kept a year, then purged.
    const purge = new Date(`${row!['purge_after'] as string}T00:00:00Z`).getTime();
    expect(Math.round((purge - Date.now()) / 86_400_000)).toBeGreaterThanOrEqual(364);
  });

  it('takes JSON only: a plain form post is refused before the route runs, and stores nothing', async () => {
    const b = body();
    const before = events.length;
    const r = await submitForm({ name: b.name, company: b.company, email: b.email as string, country: 'GH', outletsBand: '21+', website: '' });
    expect(r.status).toBe(415);
    expect(events.length).toBe(before); // the handler never ran
    expect(await leadsByCompany(b.company)).toEqual([]);
  });

  it('invalid input is a 400 and stores nothing', async () => {
    const b = body();
    for (const bad of [
      body({ company: b.company, email: 'not-an-email' }),
      body({ company: b.company, outletsBand: '7' }),
      body({ company: b.company, country: 'Ghana' }),
      body({ company: b.company, message: 'x'.repeat(2001) }),
      body({ company: b.company, tenantId: uuidv7() }), // no field a client may add
      body({ company: '   ' }),
    ]) {
      const r = await submitJson(bad);
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: 'bad_request' });
    }
    expect(await leadsByCompany(b.company)).toEqual([]);
  });
});

describe('abuse answers exactly as success does, and stores nothing', () => {
  it('the honeypot', async () => {
    const b = body({ website: 'http://spam.example' });
    const r = await submitJson(b);
    expect([r.status, r.body, r.outcome]).toEqual([202, { ok: true }, 'honeypot']);
    expect(await leadsByCompany(b.company as string)).toEqual([]);
  });

  it('a form filled faster than a person can', async () => {
    const b = body({ elapsedMs: 400 });
    const r = await submitJson(b);
    expect([r.status, r.body, r.outcome]).toEqual([202, { ok: true }, 'too_fast']);
    expect(await leadsByCompany(b.company as string)).toEqual([]);
  });

  it('the same email and company twice in a day is stored once', async () => {
    const b = body();
    expect((await submitJson(b)).outcome).toBe('accepted');
    const again = await submitJson({ ...b, company: (b.company as string).toUpperCase(), email: (b.email as string).toUpperCase() });
    expect([again.status, again.body, again.outcome]).toEqual([202, { ok: true }, 'duplicate']);
    expect(await leadsByCompany(b.company as string)).toHaveLength(1);
  });

  it('a sixth request in an hour from one address is not stored — the limit is in the database', async () => {
    const addr = nextIp();
    for (let i = 0; i < 5; i++) expect((await submitJson(body(), addr)).outcome).toBe('accepted');
    const sixth = body();
    const r = await submitJson(sixth, addr);
    expect([r.status, r.body, r.outcome]).toEqual([202, { ok: true }, 'limited']);
    expect(await leadsByCompany(sixth.company as string)).toEqual([]);
    // Another address is unaffected.
    expect((await submitJson(body(), nextIp())).outcome).toBe('accepted');
  });

  it('a failure to store is a 503, never a silent success', async () => {
    const failing = await buildServer({
      deps: rig.h.deps,
      publicLeads: {
        marketingOrigin: MARKETING,
        ipPepper: PEPPER,
        preTenant: { withoutTenant: () => Promise.reject(new Error('connection refused')) },
      },
    });
    const res = await failing.inject({
      method: 'POST',
      url: '/public/demo-requests',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(body()),
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'unavailable' });
    await failing.close();
  });
});

describe('CORS: the marketing site reaches /public/* and nothing else', () => {
  const preflight = (origin: string, url: string) =>
    rig.app.inject({
      method: 'OPTIONS',
      url,
      headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });

  it('the marketing origin may call /public/demo-requests', async () => {
    const res = await preflight(MARKETING, '/public/demo-requests');
    expect(res.headers['access-control-allow-origin']).toBe(MARKETING);
  });

  it('the marketing origin may not call the tenant API', async () => {
    for (const url of ['/trpc/admin.users.list', '/auth/config', '/sync/token']) {
      const res = await preflight(MARKETING, url);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('the PWA and an unknown origin may not call /public/*', async () => {
    for (const origin of [PWA, 'https://evil.example']) {
      const res = await preflight(origin, '/public/demo-requests');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('the API refuses to start with the marketing origin in CORS_ORIGINS', async () => {
    await expect(
      buildServer({
        deps: rig.h.deps,
        corsOrigins: [PWA, MARKETING],
        publicLeads: { marketingOrigin: MARKETING, ipPepper: PEPPER, preTenant: { withoutTenant: (fn) => rig.h.db.asAppUserWithoutTenant(fn) } },
      }),
    ).rejects.toThrow(/MARKETING_ORIGIN must be its own origin/);
  });

  it('with no MARKETING_ORIGIN the route does not exist', async () => {
    const bare = await buildServer({ deps: rig.h.deps });
    const res = await bare.inject({ method: 'POST', url: '/public/demo-requests', headers: { 'content-type': 'application/json' }, payload: '{}' });
    expect(res.statusCode).toBe(404);
    await bare.close();
  });
});

describe('configuration fails closed', () => {
  it('production requires https and a real pepper', () => {
    expect(publicLeadsFromEnv({})).toBeUndefined();
    expect(() => publicLeadsFromEnv({ NODE_ENV: 'production', MARKETING_ORIGIN: 'http://www.example.test' })).toThrow(/https/);
    expect(() => publicLeadsFromEnv({ NODE_ENV: 'production', MARKETING_ORIGIN: MARKETING })).toThrow(/DEMO_REQUEST_IP_PEPPER/);
    expect(() => publicLeadsFromEnv({ NODE_ENV: 'production', MARKETING_ORIGIN: MARKETING, DEMO_REQUEST_IP_PEPPER: 'short' })).toThrow(
      /DEMO_REQUEST_IP_PEPPER/,
    );
    expect(() => publicLeadsFromEnv({ MARKETING_ORIGIN: `${MARKETING}/demo` })).toThrow(/no path/);
    expect(publicLeadsFromEnv({ NODE_ENV: 'production', MARKETING_ORIGIN: `${MARKETING}/`, DEMO_REQUEST_IP_PEPPER: PEPPER })).toEqual({
      marketingOrigin: MARKETING,
      ipPepper: PEPPER,
    });
  });
});

describe('privileges, as the real roles with converged grants', () => {
  beforeAll(async () => {
    await rig.h.db.exec(`create role erp_operator nosuperuser nobypassrls nologin`);
    await rig.h.db.exec(`create role erp_jobs nosuperuser nobypassrls nologin`);
    await rig.h.db.exec(grantsSql());
  });

  const as = <T>(role: string, sql: string, args: unknown[] = []) =>
    rig.h.db.asAdmin(async (tx) => {
      await tx.query(`set local role ${role}`);
      return tx.query<T>(sql, args);
    });

  it('app_user — every tenant request — cannot read, write or delete a lead', async () => {
    await expect(as('app_user', `select count(*) from platform.demo_request`)).rejects.toThrow(/permission denied/);
    await expect(
      as('app_user', `insert into platform.demo_request (id, name, company, email, country_code, outlets_band, ip_hash)
                      values ($1, 'x', 'y', 'z@example.com', 'GH', '1', $2)`, [uuidv7(), Buffer.alloc(32)]),
    ).rejects.toThrow(/permission denied/);
    await expect(as('app_user', `delete from platform.demo_request`)).rejects.toThrow(/permission denied/);
    // Nor, holding a tenant in the GUC, through any tenant route: the table
    // has no tenant_id and app_user holds no grant on it at all.
    await expect(as('app_user', `select platform.purge_demo_requests()`)).rejects.toThrow(/permission denied/);
  });

  it('erp_operator reads leads and moves only their status — never their content, never insert or delete', async () => {
    const b = body();
    await submitJson(b);
    const seen = await as<{ n: number }>('erp_operator', `select count(*)::int as n from platform.demo_request where company = $1`, [b.company]);
    expect(seen.rows[0]?.n).toBe(1);
    await as('erp_operator', `update platform.demo_request set status = 'contacted', status_changed_at = now() where company = $1`, [b.company]);
    await expect(as('erp_operator', `update platform.demo_request set email = 'x@example.com' where company = $1`, [b.company])).rejects.toThrow(
      /permission denied/,
    );
    await expect(as('erp_operator', `delete from platform.demo_request where company = $1`, [b.company])).rejects.toThrow(/permission denied/);
    await expect(
      as('erp_operator', `select platform.submit_demo_request($1, 'a', 'b', 'c@example.com', null, 'GH', '1', null, $2)`, [uuidv7(), Buffer.alloc(32)]),
    ).rejects.toThrow(/permission denied/);
  });

  it('erp_jobs only purges — through the function, never a DELETE of its own', async () => {
    await expect(as('erp_jobs', `delete from platform.demo_request`)).rejects.toThrow(/permission denied/);
    await expect(as('erp_jobs', `select count(*) from platform.demo_request`)).rejects.toThrow(/permission denied/);
    const r = await as<{ n: number }>('erp_jobs', `select platform.purge_demo_requests() as n`);
    expect(typeof r.rows[0]?.n).toBe('number');
  });
});

describe('retention', () => {
  it('leads.purge_expired deletes what has passed purge_after, and only that', async () => {
    const keep = body();
    const drop = body();
    await submitJson(keep);
    await submitJson(drop);
    await rig.h.db.asAdmin((tx) => tx.query(`update platform.demo_request set purge_after = current_date - 1 where company = $1`, [drop.company]));

    const ctx = {
      ops: { query: (sql: string, args?: unknown[]) => rig.h.db.asAdmin((tx) => tx.query(sql, args ?? [])) },
    } as unknown as JobContext;
    const result = await leadPurgeJob().run(ctx);
    expect(result.summary?.['purged']).toBeGreaterThanOrEqual(1);
    expect(await leadsByCompany(drop.company as string)).toEqual([]);
    expect(await leadsByCompany(keep.company as string)).toHaveLength(1);
  });
});

describe('the daily cap', () => {
  // Last: it fills the day's quota for this database.
  it('after 200 requests in a day, the next is answered as success and not stored', async () => {
    await rig.h.db.asAdmin((tx) =>
      tx.query(
        `insert into platform.demo_request (id, name, company, email, country_code, outlets_band, ip_hash)
         select gen_random_uuid(), 'Bulk', 'Bulk ' || g, 'bulk' || g || '@example.com', 'GH', '1', sha256(g::text::bytea)
           from generate_series(1, 200) g`,
      ),
    );
    const b = body();
    const r = await submitJson(b);
    expect([r.status, r.body, r.outcome]).toEqual([202, { ok: true }, 'limited']);
    expect(await leadsByCompany(b.company as string)).toEqual([]);
  });
});
