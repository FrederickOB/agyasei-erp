/**
 * Which changes are worth waking the outbox drain for (powersync.ts wires it
 * into the SyncRuntime's change subscription).
 *
 * The device-only tables other than the outbox — the cart, the till,
 * configuration, print jobs, receipt-number blocks — hold no upload work and
 * gate none. Everything else may: the outbox is the work itself, and a
 * downloaded row can be what lets a refused op through on its next attempt.
 * A change that cannot name its tables always wakes it.
 */
import type { ChangedTables } from '../db';
import { LOCAL_TABLES } from '../schema';

const NOT_UPLOAD_WORK: ReadonlySet<string> = new Set(
  LOCAL_TABLES.filter((t) => t.localOnly && t.name !== 'outbox').map((t) => t.name),
);

export function mayCarryUploadWork(changed: ChangedTables): boolean {
  if (changed === null) return true;
  for (const table of changed) if (!NOT_UPLOAD_WORK.has(table)) return true;
  return false;
}
