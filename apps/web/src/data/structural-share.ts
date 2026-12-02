/**
 * Keep what did not change.
 *
 * A live read re-runs and builds brand-new objects even when the rows are the
 * same rows, and React compares by reference: every re-run used to re-render
 * its component and everything under it — the whole app, for the reads at the
 * root (the currency, the price list). `replaceEqualDeep(prev, next)` returns
 * `prev` itself when nothing differs, and otherwise a value in which every
 * unchanged part is still the PREVIOUS object — so one changed product
 * re-renders one product card, not the catalogue.
 *
 * Exact, not approximate: two values are equal only if every leaf is
 * `Object.is`-equal (bigint compares by value; money stays exact). Plain
 * objects, arrays, Maps, Sets and Dates are compared structurally; anything
 * else — a class instance, a function — counts as changed unless it is the
 * very same object, which can only ever cost a render, never hide a change.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function replaceEqualDeep<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return prev as T;

  if (Array.isArray(prev) && Array.isArray(next)) {
    let same = prev.length === next.length;
    const merged = next.map((item: unknown, i: number) => {
      const kept = i < prev.length ? replaceEqualDeep(prev[i], item) : item;
      if (!Object.is(kept, prev[i]) || i >= prev.length) same = false;
      return kept;
    });
    return (same ? prev : merged) as T;
  }

  if (isPlainObject(prev) && isPlainObject(next)) {
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    let same = prevKeys.length === nextKeys.length;
    const merged = Object.create(Object.getPrototypeOf(next) as object | null) as Record<string, unknown>;
    for (const key of nextKeys) {
      const had = Object.prototype.hasOwnProperty.call(prev, key);
      const kept = had ? replaceEqualDeep(prev[key], next[key]) : next[key];
      if (!had || !Object.is(kept, prev[key])) same = false;
      merged[key] = kept;
    }
    return (same ? prev : merged) as T;
  }

  if (prev instanceof Map && next instanceof Map) {
    if (prev.size !== next.size) return next;
    for (const [key, value] of next) {
      if (!prev.has(key) || !Object.is(replaceEqualDeep(prev.get(key), value), prev.get(key))) return next;
    }
    return prev as T;
  }

  if (prev instanceof Set && next instanceof Set) {
    if (prev.size !== next.size) return next;
    for (const value of next) if (!prev.has(value)) return next;
    return prev as T;
  }

  if (prev instanceof Date && next instanceof Date) {
    return (prev.getTime() === next.getTime() ? prev : next) as T;
  }

  return next;
}
