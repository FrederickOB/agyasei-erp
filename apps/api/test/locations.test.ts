/**
 * Locations after onboarding, the generic template, and the setup checklist
 * (onboarding proposal §3.4, PR D).
 *
 * The SYNC claim is the one that matters (CLAUDE.md §2.7 category 2, §2.6
 * "sync rules are the authorization boundary"): a branch added under a group
 * reaches the devices whose scope covers that group — at once, in the same
 * transaction — and no other device, in this tenant or another.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@erp/db';
import { GENERIC_TEMPLATE_ID } from '@erp/db/seed';
import type { VerifiedIdentity } from '../src/auth.js';
import { createApiHarness, type ApiHarness } from './util.js';

let h: ApiHarness;
let tenantA: string;
let tenantB: string;
let ownerA: VerifiedIdentity;
let root: string;
let regions: string[];

const key = () => uuidv7();

/** An active device scoped at `locationId`, used by a user holding `roleRef` at the root. */
async function deviceAt(tenantId: string, locationId: string): Promise<{ deviceId: string; userId: string }> {
  const userId = uuidv7();
  const tenantRoot = await h.rootLocation(tenantId);
  await h.grantRole(tenantId, userId, 'counter_staff', tenantRoot);
  const deviceId = uuidv7();
  await h.db.asAdmin(async (tx) => {
    const w = uuidv7();
    await tx.query(
      `insert into app.write_log
         (tenant_id, id, origin, hlc, claimed_hlc, device_id, user_id, location_id, op, schema_version, request_hash)
       values ($1, $2, 'SERVER', $3, $4, null, $5, null, 'test.device', 1, decode(md5($6) || md5($6), 'hex'))`,
      [tenantId, w, h.deps.clock.next(), h.deps.clock.next(), userId, `device-fixture-${w}`],
    );
    await tx.query(
      `insert into app.device (tenant_id, id, write_id, hlc, label, form_factor, public_jwk, jkt, status, enrolled_by)
       values ($1, $2, $3, $4, 'Scope test tablet', 'tablet', '{"kty":"EC"}'::jsonb, $5, 'active', $6)`,
      [tenantId, deviceId, w, h.deps.clock.next(), `jkt-${deviceId}`.padEnd(43, 'x'), userId],
    );
    await tx.query(
      `insert into app.device_location_scope (tenant_id, id, write_id, hlc, device_id, location_id, added_by)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, uuidv7(), w, h.deps.clock.next(), deviceId, locationId, userId],
    );
  });
  return { deviceId, userId };
}

/** What a device syncs: its rows in the 0024 projection, read as the database sees them. */
async function synced(tenantId: string, deviceId: string): Promise<Set<string>> {
  return h.db.asAdmin(async (tx) => {
    const r = await tx.query<{ location_id: string }>(
      `select location_id from app.device_sync_location_scope where tenant_id = $1 and device_id = $2`,
      [tenantId, deviceId],
    );
    return new Set(r.rows.map((x) => x.location_id));
  });
}

async function newOutlet(parentId: string, code: string, identity = ownerA): Promise<string> {
  const { locationId } = await h.callerFor(identity).admin.locations.create({
    idempotencyKey: key(),
    name: `Branch ${code}`,
    code,
    kind: 'OUTLET',
    parentId,
  });
  return locationId;
}

beforeAll(async () => {
  h = await createApiHarness();
  tenantA = await h.provisionTenant('locations-a');
  await h.applyTemplate(tenantA, true);
  tenantB = await h.provisionTenant('locations-b');
  await h.applyTemplate(tenantB, true);
  ownerA = await h.identityFor(tenantA);
  root = await h.rootLocation(tenantA);
  regions = await h.db.withTenant(tenantA, async (tx) =>
    (
      await tx.query<{ id: string }>(
        `select id from app.location where kind = 'GROUP' and parent_id = $1 and deleted_at is null order by code`,
        [root],
      )
    ).rows.map((r) => r.id),
  );
  expect(regions.length).toBeGreaterThanOrEqual(2);
});

afterAll(async () => {
  await h.close();
});

describe('admin.locations.create', () => {
  it('a new branch reaches exactly the devices whose scope covers its parent — no other device, no other tenant', async () => {
    const [regionX, regionY] = regions as [string, string];
    const underX = await deviceAt(tenantA, regionX);
    const yOutlet = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ id: string }>(`select id from app.location where parent_id = $1 and kind = 'OUTLET' order by code limit 1`, [regionY])).rows[0]!.id,
    );
    const atSibling = await deviceAt(tenantA, yOutlet);
    const bRoot = await h.rootLocation(tenantB);
    const inB = await deviceAt(tenantB, bRoot);

    const beforeX = await synced(tenantA, underX.deviceId);
    const beforeSibling = await synced(tenantA, atSibling.deviceId);
    const beforeB = await synced(tenantB, inB.deviceId);
    expect(beforeX.size).toBeGreaterThan(0); // non-vacuity: the projection admits this pair
    expect(beforeB.size).toBeGreaterThan(0);

    const id = await newOutlet(regionX, 'NEW-01');
    const transit = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ id: string; code: string; kind: string }>(`select id, code, kind from app.location where parent_id = $1`, [id])).rows,
    );
    expect(transit).toEqual([{ id: expect.any(String), code: 'TRA-NEW-01', kind: 'TRANSIT' }]);

    const afterX = await synced(tenantA, underX.deviceId);
    expect(afterX.has(id)).toBe(true);
    expect(afterX.has(transit[0]!.id)).toBe(true);
    expect(afterX.size).toBe(beforeX.size + 2);
    expect(await synced(tenantA, atSibling.deviceId)).toEqual(beforeSibling);
    expect(await synced(tenantB, inB.deviceId)).toEqual(beforeB);

    // Tenant B cannot see it at all.
    const seenByB = await h.db.withTenant(tenantB, async (tx) =>
      (await tx.query(`select 1 from app.location where id = $1`, [id])).rows.length,
    );
    expect(seenByB).toBe(0);
  });

  it('a selling location gets a receipt counter from the tenant’s own default format; the closure is maintained', async () => {
    const id = await newOutlet(regions[0]!, 'NEW-02');
    const rows = await h.db.withTenant(tenantA, async (tx) => ({
      counter: (
        await tx.query<{ number_format: string; number_prefix: string; block_size: number; next_start: string }>(
          `select number_format, number_prefix, block_size, next_start::text from app.sequence_counter
            where location_id = $1 and sequence_key = 'RECEIPT'`,
          [id],
        )
      ).rows,
      def: (
        await tx.query<{ number_format: string; number_prefix: string; block_size: number }>(
          `select number_format, number_prefix, block_size from app.sequence_default where sequence_key = 'RECEIPT'`,
        )
      ).rows[0]!,
      ancestors: (
        await tx.query<{ ancestor_id: string }>(`select ancestor_id from app.location_closure where descendant_id = $1`, [id])
      ).rows.map((r) => r.ancestor_id),
    }));
    expect(rows.counter).toEqual([{ ...rows.def, next_start: '1' }]);
    expect(rows.ancestors).toEqual(expect.arrayContaining([id, regions[0], root]));
  });

  it('a warehouse holds stock (transit node) but prints no receipts (no counter); a group gets neither', async () => {
    const c = h.callerFor(ownerA);
    const { locationId: wh } = await c.admin.locations.create({ idempotencyKey: key(), name: 'Yard', code: 'WH-01', kind: 'WAREHOUSE', parentId: root });
    const { locationId: grp } = await c.admin.locations.create({ idempotencyKey: key(), name: 'North', code: 'REG-NEW', kind: 'GROUP', parentId: root });
    const shape = await h.db.withTenant(tenantA, async (tx) => {
      const children = async (p: string) => (await tx.query(`select 1 from app.location where parent_id = $1`, [p])).rows.length;
      const counters = async (l: string) => (await tx.query(`select 1 from app.sequence_counter where location_id = $1`, [l])).rows.length;
      return { whChildren: await children(wh), whCounters: await counters(wh), grpChildren: await children(grp), grpCounters: await counters(grp) };
    });
    expect(shape).toEqual({ whChildren: 1, whCounters: 0, grpChildren: 0, grpCounters: 0 });
    // A branch can go under the new region.
    await expect(newOutlet(grp, 'NEW-03')).resolves.toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a replay is the same act: one location, the same id', async () => {
    const k = key();
    const input = { idempotencyKey: k, name: 'Twice', code: 'TWICE', kind: 'OUTLET' as const, parentId: regions[0]! };
    const first = await h.callerFor(ownerA).admin.locations.create(input);
    const again = await h.callerFor(ownerA).admin.locations.create(input);
    expect(again).toEqual(first);
    const n = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query(`select 1 from app.location where code in ('TWICE', 'TRA-TWICE')`)).rows.length,
    );
    expect(n).toBe(2);
  });

  it('refuses: no admin.location.manage, a branch as parent, a taken code, another tenant’s group', async () => {
    const staff = await h.principal(tenantA, { roleRef: 'counter_staff', scopeLocationId: root });
    await expect(newOutlet(regions[0]!, 'NOPE-01', staff)).rejects.toThrow(/FORBIDDEN|no administration/);
    // An outlet manager holds admin.* at their outlet but not admin.location.manage tenant-wide.
    const outlet = (await h.outlets(tenantA, 1))[0]!.id;
    const manager = await h.principal(tenantA, { roleRef: 'outlet_manager', scopeLocationId: outlet });
    await expect(newOutlet(regions[0]!, 'NOPE-02', manager)).rejects.toThrow(/FORBIDDEN|admin\.location\.manage|no administration/);

    await expect(newOutlet(outlet, 'NOPE-03')).rejects.toThrow(/under a group/);
    await newOutlet(regions[0]!, 'DUP-01');
    await expect(newOutlet(regions[0]!, 'DUP-01')).rejects.toThrow(/already used/);
    // A code that is another branch's transit code is taken too.
    await expect(newOutlet(regions[0]!, 'TRA-DUP-01')).rejects.toThrow(/already used/);

    const bRegion = await h.db.withTenant(tenantB, async (tx) =>
      (await tx.query<{ id: string }>(`select id from app.location where kind = 'GROUP' and parent_id is not null limit 1`)).rows[0]!.id,
    );
    const foreign = await newOutlet(bRegion, 'NOPE-04').catch((e: Error) => e.message);
    const nowhere = await newOutlet(uuidv7(), 'NOPE-05').catch((e: Error) => e.message);
    expect(foreign).toBe(nowhere); // B's group answers exactly as one that exists nowhere
    expect(foreign).toMatch(/no such parent/);
  });

  it('with no default format, the branch gets no counter and the checklist names it', async () => {
    await h.db.withTenant(tenantA, (tx) =>
      tx.query(`update app.sequence_default set deleted_at = transaction_timestamp() where sequence_key = 'RECEIPT'`),
    );
    try {
      const id = await newOutlet(regions[1]!, 'BARE-01');
      const counters = await h.db.withTenant(tenantA, async (tx) =>
        (await tx.query(`select 1 from app.sequence_counter where location_id = $1`, [id])).rows.length,
      );
      expect(counters).toBe(0);
      const list = await h.callerFor(ownerA).setup.checklist();
      expect(list.steps.receiptNumbering.done).toBe(false);
      expect(list.steps.receiptNumbering.missing.map((m) => m.code)).toEqual(['BARE-01']);
    } finally {
      await h.db.withTenant(tenantA, (tx) =>
        tx.query(`update app.sequence_default set deleted_at = null where sequence_key = 'RECEIPT'`),
      );
    }
  });
});

describe('applying a template to a live company', () => {
  it('needs tenant-wide admin.role.manage and admin.location.manage — staff cannot add the pilot network', async () => {
    const outlets = () =>
      h.db.withTenant(tenantA, async (tx) => (await tx.query(`select 1 from app.location where kind = 'OUTLET'`)).rows.length);
    const before = await outlets();
    const staff = await h.principal(tenantA, { roleRef: 'counter_staff', scopeLocationId: root });
    const outlet = (await h.outlets(tenantA, 1))[0]!.id;
    const manager = await h.principal(tenantA, { roleRef: 'outlet_manager', scopeLocationId: outlet });
    const noGrant = await h.identityFor(tenantA, { role: 'onboarding', grant: 'none' });
    for (const who of [staff, manager, noGrant]) {
      await expect(
        h.callerFor(who).provisioning.applyTemplate({ template: 'construction-materials-gh', includePilotLocations: true }),
      ).rejects.toThrow(/FORBIDDEN|admin\.(role|location)\.manage/);
      await expect(h.callerFor(who).provisioning.ensureSequenceCounters()).rejects.toThrow(/FORBIDDEN|admin\.location\.manage/);
    }
    expect(await outlets()).toBe(before);
    // The owner holds both at the root: a re-apply is allowed and adds nothing —
    // including no second counter for a branch admin.locations.create numbered.
    const added = await newOutlet(regions[0]!, 'REAPPLY-01');
    const counters = () =>
      h.db.withTenant(tenantA, async (tx) => (await tx.query(`select 1 from app.sequence_counter where deleted_at is null`)).rows.length);
    const countersBefore = await counters();
    // Outlets still without a counter (an earlier test made one on purpose) are the only ones filled in.
    const uncounted = await h.db.withTenant(tenantA, async (tx) =>
      (
        await tx.query(
          `select 1 from app.location l where l.kind = 'OUTLET' and l.deleted_at is null
             and not exists (select 1 from app.sequence_counter sc where sc.location_id = l.id and sc.sequence_key = 'RECEIPT' and sc.deleted_at is null)`,
        )
      ).rows.length,
    );
    const addedCounter = () =>
      h.db.withTenant(tenantA, async (tx) =>
        (await tx.query<{ id: string }>(`select id from app.sequence_counter where location_id = $1 and deleted_at is null`, [added])).rows,
      );
    const addedBefore = await addedCounter();
    const r = await h.callerFor(ownerA).provisioning.applyTemplate({ template: 'construction-materials-gh', includePilotLocations: true });
    expect(r.sequenceCounters).toBe(uncounted);
    expect((await h.callerFor(ownerA).provisioning.ensureSequenceCounters()).locations).toBe(0);
    expect(await outlets()).toBe(before + 1);
    expect(await counters()).toBe(countersBefore + uncounted);
    expect(addedBefore).toHaveLength(1);
    expect(await addedCounter()).toEqual(addedBefore);
  });
});

describe('the closure (0038)', () => {
  it('rows added on insert are exactly the rows a full rebuild produces', async () => {
    const grp = (
      await h.callerFor(ownerA).admin.locations.create({ idempotencyKey: key(), name: 'East', code: 'REG-EAST', kind: 'GROUP', parentId: root })
    ).locationId;
    await newOutlet(grp, 'EAST-01');
    await newOutlet(grp, 'EAST-02');
    const snapshot = () =>
      h.db.withTenant(tenantA, async (tx) =>
        (
          await tx.query<{ id: string; ancestor_id: string; descendant_id: string; depth: number }>(
            `select id, ancestor_id, descendant_id, depth from app.location_closure order by id`,
          )
        ).rows,
      );
    const incremental = await snapshot();
    await h.db.withTenant(tenantA, (tx) => tx.query(`select app.rebuild_location_closure($1)`, [tenantA]));
    expect(await snapshot()).toEqual(incremental);
  });
});

describe('admin.locations.update and deactivate', () => {
  it('renames and recodes; a transit node is edited through its location', async () => {
    const id = await newOutlet(regions[0]!, 'REN-01');
    await h.callerFor(ownerA).admin.locations.update({ idempotencyKey: key(), locationId: id, name: 'Renamed', code: 'REN-02' });
    const row = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ code: string; name: string }>(`select code, name from app.location where id = $1`, [id])).rows[0],
    );
    expect(row).toEqual({ code: 'REN-02', name: 'Renamed' });
    const transit = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ id: string; code: string; name: string }>(`select id, code, name from app.location where parent_id = $1`, [id])).rows[0]!,
    );
    // The transit node follows, so the old code is free again for a new branch.
    expect({ code: transit.code, name: transit.name }).toEqual({ code: 'TRA-REN-02', name: 'Renamed — in transit' });
    await newOutlet(regions[0]!, 'REN-01');
    // A code whose transit twin is taken is refused.
    const other = await newOutlet(regions[0]!, 'REN-03');
    await expect(
      h.callerFor(ownerA).admin.locations.update({ idempotencyKey: key(), locationId: other, code: 'TRA-REN-02' }),
    ).rejects.toThrow(/already used/);
    const transitId = transit.id;
    await expect(
      h.callerFor(ownerA).admin.locations.update({ idempotencyKey: key(), locationId: transitId, name: 'x' }),
    ).rejects.toThrow(/transit node/);
  });

  it('refuses while stock is on hand, a till is open, or branches sit under it; the root never', async () => {
    const c = h.callerFor(ownerA);
    const deactivate = (locationId: string) => c.admin.locations.deactivate({ idempotencyKey: key(), locationId });

    // Stock on hand.
    const stocked = await newOutlet(regions[0]!, 'STK-01');
    const product = await h.pickProduct(tenantA);
    await h.db.asAdmin(async (tx) => {
      const w = uuidv7();
      await tx.query(
        `insert into app.write_log (tenant_id, id, origin, hlc, op, schema_version, request_hash)
         values ($1, $2, 'SERVER', $3, 'test.stock', 1, decode('00', 'hex'))`,
        [tenantA, w, h.deps.clock.next()],
      );
      await tx.query(
        `insert into app.stock_movement
           (tenant_id, id, write_id, hlc, location_id, product_id, qty_delta, qty_scale, uom_id, reason_id,
            source_kind, occurred_at, business_date)
         select $1, $2, $3, $4, $5, $6, 5, 0, $7, r.id, 'OPENING', now(), current_date
           from app.movement_reason r where r.tenant_id = $1 and r.code = 'OPENING'`,
        [tenantA, uuidv7(), w, h.deps.clock.next(), stocked, product.id, product.uomId],
      );
    });
    await expect(deactivate(stocked)).rejects.toThrow(/stock is still on hand/);

    // An open till.
    const tilled = await newOutlet(regions[0]!, 'TIL-01');
    await h.openTill(tenantA, tilled, '2026-12-10');
    await expect(deactivate(tilled)).rejects.toThrow(/till is still open/);

    // Active branches under a group; the root.
    await expect(deactivate(regions[0]!)).rejects.toThrow(/active locations under it/);
    await expect(deactivate(root)).rejects.toThrow(/top of the tree/);

    // An empty branch goes, with its transit node.
    const empty = await newOutlet(regions[1]!, 'EMP-01');
    await deactivate(empty);
    const states = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ is_active: boolean }>(`select is_active from app.location where id = $1 or parent_id = $1`, [empty])).rows.map(
        (r) => r.is_active,
      ),
    );
    expect(states).toEqual([false, false]);
  });
});

describe('the generic template', () => {
  let g: string;
  let ownerG: VerifiedIdentity;

  beforeAll(async () => {
    g = await h.provisionTenant('generic-co');
    const onboarding = await h.identityFor(g, { role: 'onboarding', grant: 'none' });
    await h.callerFor(onboarding).provisioning.applyTemplate({ template: GENERIC_TEMPLATE_ID });
    ownerG = await h.identityFor(g);
  });

  it('seeds roles, units, one retail list in the pack’s currency and a numbering format — and no catalogue', async () => {
    const shape = await h.db.withTenant(g, async (tx) => {
      const n = async (sql: string) => Number((await tx.query<{ n: string }>(sql)).rows[0]!.n);
      return {
        products: await n(`select count(*)::text as n from app.product`),
        categories: await n(`select count(*)::text as n from app.product_category`),
        suppliers: await n(`select count(*)::text as n from app.supplier`),
        roles: await n(`select count(*)::text as n from app.role`),
        owners: await n(`select count(*)::text as n from app.role where is_owner`),
        lists: (
          await tx.query<{ code: string; currency_code: string }>(`select code, currency_code from app.price_list`)
        ).rows,
        pack: (
          await tx.query<{ currency_code: string }>(
            `select j.currency_code from platform.jurisdiction j join platform.tenant t on t.jurisdiction_code = j.code`,
          )
        ).rows[0]!.currency_code,
        defaults: await n(`select count(*)::text as n from app.sequence_default where sequence_key = 'RECEIPT'`),
      };
    });
    expect(shape).toMatchObject({ products: 0, categories: 0, suppliers: 0, roles: 4, owners: 1, defaults: 1 });
    expect(shape.lists).toEqual([{ code: 'RETAIL', currency_code: shape.pack }]);
  });

  it('keeps the two counter prohibitions as the ABSENCE of two permission rows', async () => {
    const counterPerms = await h.db.withTenant(g, async (tx) =>
      (
        await tx.query<{ permission_code: string }>(
          `select rp.permission_code from app.role_permission rp join app.role r on r.id = rp.role_id
            where r.origin_ref = 'role:sales_staff'`,
        )
      ).rows.map((r) => r.permission_code),
    );
    expect(counterPerms).toContain('sale.record');
    expect(counterPerms).not.toContain('sale.override_price');
    expect(counterPerms).not.toContain('credit.limit.change');
  });

  it('is idempotent, and refuses a pilot network it does not ship', async () => {
    const onboarding = await h.identityFor(g, { role: 'onboarding', grant: 'none' });
    const count = () => h.db.withTenant(g, async (tx) => (await tx.query(`select 1 from app.role_permission`)).rows.length);
    const before = await count();
    // The bootstrap edge closes once the template has made roles.
    await expect(h.callerFor(onboarding).provisioning.applyTemplate({ template: GENERIC_TEMPLATE_ID })).rejects.toThrow(
      /FORBIDDEN|admin\.role\.manage/,
    );
    await h.callerFor(ownerG).provisioning.applyTemplate({ template: GENERIC_TEMPLATE_ID });
    expect(await count()).toBe(before);
    await expect(
      h.callerFor(ownerG).provisioning.applyTemplate({ template: GENERIC_TEMPLATE_ID, includePilotLocations: true }),
    ).rejects.toThrow(/no pilot location network/);
  });

  it('its first branch is numbered from its own format; the checklist walks from empty to a branch', async () => {
    const gRoot = await h.rootLocation(g);
    const empty = await h.callerFor(ownerG).setup.checklist();
    expect(empty.steps.locations).toEqual({ done: false, outlets: 0 });
    expect(empty.steps.catalogue.done).toBe(false);
    expect(empty.steps.receiptNumbering.done).toBe(false);
    // The generic template ships no chart of accounts (§2.8): books stay open.
    expect(empty.steps.books).toEqual({ done: false, postableAccounts: 0 });
    // Registered but not yet activated by the operator: go-live is the last step.
    expect(empty.tenantStatus).toBe('provisioning');
    expect(empty.steps.goLive.done).toBe(false);

    const { locationId } = await h.callerFor(ownerG).admin.locations.create({
      idempotencyKey: key(),
      name: 'High Street',
      code: 'HS',
      kind: 'OUTLET',
      parentId: gRoot,
    });
    const fmt = await h.db.withTenant(g, async (tx) =>
      (await tx.query<{ number_prefix: string }>(`select number_prefix from app.sequence_counter where location_id = $1`, [locationId])).rows,
    );
    expect(fmt).toEqual([{ number_prefix: 'RCT' }]);
    const after = await h.callerFor(ownerG).setup.checklist();
    expect(after.steps.locations).toEqual({ done: true, outlets: 1 });
    expect(after.steps.receiptNumbering).toEqual({ done: true, missing: [] });
    expect(after.steps.staffAndDevices.done).toBe(false);
  });
});

describe('admin.devices.issueCode', () => {
  it('returns a link carrying the code in the fragment, and none on a replay', async () => {
    const outlet = (await h.outlets(tenantA, 1))[0]!.id;
    const k = key();
    const input = { idempotencyKey: k, label: 'Till QR', formFactor: 'tablet' as const, locationId: outlet };
    const first = await h.callerFor(ownerA).admin.devices.issueCode(input);
    expect(first.code).not.toBeNull();
    expect(first.enrolUrl).toBe(`${h.deps.publicWebUrl}/#enrol=${encodeURIComponent(first.code!)}`);
    const again = await h.callerFor(ownerA).admin.devices.issueCode(input);
    expect(again.enrolUrl).toBeNull();
  });
});
