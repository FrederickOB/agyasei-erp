/**
 * Which local tables a statement touches — the two facts the change bus
 * (db.ts) needs to re-run a live read only when something it read changed.
 *
 * Both answers are deliberately CONSERVATIVE, because the two ways of being
 * wrong are not equally bad:
 *
 *   · Naming a table a statement does not really touch costs one needless
 *     re-run. A string literal ('sale'), an alias or a column that happens to
 *     share a table's name all do this, and all are harmless.
 *   · MISSING a table a read depends on leaves a screen showing stale data.
 *     So a read is credited with EVERY local table name that appears in it,
 *     anywhere, and a read that names none at all (`SELECT 1`, a PowerSync
 *     internal table) answers `null` — "cannot tell" — which the bus treats
 *     as depending on everything.
 *
 * PowerSync keeps table `x` in `ps_data__x` (synced) or `ps_data_local__x`
 * (local-only) behind a view called `x`; both spellings mean `x` here.
 */
import { LOCAL_TABLES } from './schema';

const KNOWN: ReadonlySet<string> = new Set(LOCAL_TABLES.map((t) => t.name));

const SYNCED_PREFIX = 'ps_data__';
const LOCAL_PREFIX = 'ps_data_local__';

/** `"ps_data__product"`, `[product]`, `Product` → `product`. */
export function normaliseTableName(raw: string): string {
  const name = raw.replace(/^["'`[]+|["'`\]]+$/g, '').toLowerCase();
  if (name.startsWith(LOCAL_PREFIX)) return name.slice(LOCAL_PREFIX.length);
  if (name.startsWith(SYNCED_PREFIX)) return name.slice(SYNCED_PREFIX.length);
  return name;
}

const WRITE_TARGET =
  /\b(?:INSERT(?:\s+OR\s+[a-z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[a-z]+)?|DELETE\s+FROM)\s+("[^"]+"|`[^`]+`|\[[^\]]+\]|[a-z_][a-z0-9_]*)/gi;
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g;

/**
 * Statement texts are a few hundred fixed templates with bound parameters, so
 * each is parsed once. Capped so a statement built per call (an `IN (?, ?…)`
 * list) cannot grow it without bound.
 */
const CACHE_LIMIT = 1_000;
const writeCache = new Map<string, readonly string[]>();
const readCache = new Map<string, ReadonlySet<string> | null>();

function remember<V>(cache: Map<string, V>, sql: string, value: V): V {
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(sql, value);
  return value;
}

/** The tables an INSERT / REPLACE / UPDATE / DELETE writes. Empty for a read. */
export function tablesWrittenBy(sql: string): readonly string[] {
  const cached = writeCache.get(sql);
  if (cached !== undefined) return cached;
  const found = new Set<string>();
  for (const match of sql.matchAll(WRITE_TARGET)) {
    const target = match[1];
    if (target !== undefined) found.add(normaliseTableName(target));
  }
  return remember(writeCache, sql, [...found]);
}

/**
 * Every local table a statement names, or `null` when it names none — and
 * `null` means "depends on everything", never "depends on nothing".
 */
export function tablesReadBy(sql: string): ReadonlySet<string> | null {
  if (readCache.has(sql)) return readCache.get(sql) ?? null;
  const found = new Set<string>();
  for (const match of sql.matchAll(IDENTIFIER)) {
    const name = normaliseTableName(match[0]);
    if (KNOWN.has(name)) found.add(name);
  }
  return remember(readCache, sql, found.size === 0 ? null : found);
}
