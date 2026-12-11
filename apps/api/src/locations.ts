/**
 * Creating a location after onboarding (onboarding proposal §3.4, PR D).
 *
 * Shared by `admin.locations.create` and the operator's provisioning saga
 * (`firstDevice.location: 'first_outlet'`), so a branch made either way is
 * the same shape as the ones tenant #1's network was seeded with:
 *
 *   · the node itself, under a GROUP (the root, or a region);
 *   · for a stock-holding kind, its own durable TRANSIT node as a child
 *     (04 §4.7.3: one per sending location, created with the location);
 *   · for a selling location, a counter per sequence key the TENANT has a
 *     default for (app.sequence_default, 0037). No default, no counter — the
 *     POS then refuses to number a receipt there and the setup checklist says
 *     so. The platform never invents a format (0006);
 *   · closure rows (0005 trigger) and the device sync projections (0024
 *     statement triggers on location_closure) follow in the same transaction,
 *     so a device whose scope covers the parent syncs the new branch at its
 *     next checkpoint, and no other device does.
 */
import { TRPCError } from '@trpc/server';
import { deterministicUuid } from '@erp/db';
import type { HlcClock } from '@erp/db';
import type { Queryable } from './db.js';

export type NewLocationKind = 'OUTLET' | 'WAREHOUSE' | 'GROUP';

/** Kinds that hold stock and so get a paired TRANSIT node (04 §4.7.3). */
const STOCK_HOLDING: ReadonlySet<string> = new Set(['OUTLET', 'WAREHOUSE']);
/** Kinds a receipt is printed at (03 §3.7.5; applySequenceCounters' rule). */
const SELLING: ReadonlySet<string> = new Set(['OUTLET']);

export interface NewLocation {
  readonly tenantId: string;
  readonly id: string;
  readonly writeId: string;
  readonly code: string;
  readonly name: string;
  readonly kind: NewLocationKind;
  readonly parentId: string;
  readonly locationTypeId: string | null;
}

export interface CreatedLocation {
  readonly id: string;
  readonly transitId: string | null;
  /** Sequence keys given a counter here. Empty for a selling location means the checklist flags it. */
  readonly sequenceKeys: readonly string[];
}

export function transitIdFor(locationId: string): string {
  return deterministicUuid('erp:location:transit', locationId);
}

export async function createLocation(tx: Queryable, clock: HlcClock, loc: NewLocation): Promise<CreatedLocation> {
  const parent = await tx.query<{ kind: string; timezone: string; is_active: boolean }>(
    `select kind, timezone, is_active from app.location where id = $1 and deleted_at is null`,
    [loc.parentId],
  );
  const p = parent.rows[0];
  if (!p) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such parent location' });
  if (p.kind !== 'GROUP') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'a location goes under a group (the business itself, or a region), not under a branch' });
  }
  if (!p.is_active) throw new TRPCError({ code: 'BAD_REQUEST', message: 'that group is inactive' });

  if (loc.locationTypeId !== null) {
    const t = await tx.query(`select 1 from app.location_type where id = $1 and deleted_at is null`, [loc.locationTypeId]);
    if (t.rows.length === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such location type' });
  }

  const transitCode = `TRA-${loc.code}`;
  const clash = await tx.query<{ code: string }>(
    `select code from app.location where code = any($1::text[]) and deleted_at is null`,
    [[loc.code, transitCode]],
  );
  if (clash.rows.length > 0) {
    throw new TRPCError({ code: 'CONFLICT', message: `the code ${clash.rows[0]!.code} is already used by another location` });
  }

  // A new branch keeps its parent's clock until someone says otherwise.
  const timezone = p.timezone;
  await tx.query(
    `insert into app.location (tenant_id, id, write_id, hlc, code, name, kind, location_type_id, parent_id, is_active, timezone)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10)`,
    [loc.tenantId, loc.id, loc.writeId, clock.next(), loc.code, loc.name, loc.kind,
     loc.kind === 'GROUP' ? null : loc.locationTypeId, loc.parentId, timezone],
  );

  let transitId: string | null = null;
  if (STOCK_HOLDING.has(loc.kind)) {
    transitId = transitIdFor(loc.id);
    await tx.query(
      `insert into app.location (tenant_id, id, write_id, hlc, code, name, kind, location_type_id, parent_id, is_active, timezone)
       values ($1, $2, $3, $4, $5, $6, 'TRANSIT', null, $7, true, $8)`,
      [loc.tenantId, transitId, loc.writeId, clock.next(), transitCode, `${loc.name} — in transit`, loc.id, timezone],
    );
  }

  const sequenceKeys: string[] = [];
  if (SELLING.has(loc.kind)) {
    const defaults = await tx.query<{ sequence_key: string; block_size: number; number_format: string; number_prefix: string }>(
      `select sequence_key, block_size, number_format, number_prefix
         from app.sequence_default where deleted_at is null order by sequence_key`,
    );
    for (const d of defaults.rows) {
      await tx.query(
        `insert into app.sequence_counter
           (tenant_id, id, write_id, hlc, sequence_key, location_id, next_start, block_size, number_format, number_prefix)
         values ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9)`,
        [loc.tenantId, deterministicUuid('erp:location:counter', loc.id, d.sequence_key), loc.writeId, clock.next(),
         d.sequence_key, loc.id, d.block_size, d.number_format, d.number_prefix],
      );
      sequenceKeys.push(d.sequence_key);
    }
  }

  return { id: loc.id, transitId, sequenceKeys };
}

/**
 * Why a location may not be deactivated, or null. Stock still on hand there
 * (or in its transit node) and a till still open there are the proposal's two
 * refusals; an active child is a third, because a group with live branches
 * under it would leave them unreachable in every picker.
 */
export async function deactivationBlocker(tx: Queryable, locationId: string): Promise<string | null> {
  const loc = await tx.query<{ parent_id: string | null }>(
    `select parent_id from app.location where id = $1 and deleted_at is null`,
    [locationId],
  );
  const row = loc.rows[0];
  if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'no such location' });
  if (row.parent_id === null) return 'the top of the tree is the business itself and cannot be deactivated';

  const children = await tx.query(
    `select 1 from app.location where parent_id = $1 and kind <> 'TRANSIT' and is_active and deleted_at is null limit 1`,
    [locationId],
  );
  if (children.rows.length > 0) return 'it still has active locations under it — deactivate or move those first';

  const stock = await tx.query(
    `select 1 from app.stock_on_hand soh
       join app.location l on l.id = soh.location_id
      where (l.id = $1 or (l.parent_id = $1 and l.kind = 'TRANSIT'))
        and soh.qty_on_hand <> 0
      limit 1`,
    [locationId],
  );
  if (stock.rows.length > 0) return 'stock is still on hand there — transfer it out or count it to zero first';

  const till = await tx.query(
    `select 1 from app.cash_session where location_id = $1 and status = 'OPEN' limit 1`,
    [locationId],
  );
  if (till.rows.length > 0) return 'a till is still open there — close it first';
  return null;
}
