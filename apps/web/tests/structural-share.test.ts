/**
 * KEEP WHAT DID NOT CHANGE — exactly.
 *
 * A live read's result replaces the previous one through `replaceEqualDeep`,
 * so an unchanged result is the SAME object (React skips the render) and a
 * changed one keeps every unchanged row's identity (a memoised row skips its
 * render). The danger is the other direction: calling two DIFFERENT values
 * equal would hide a change on screen — a price, a balance. So equality here
 * is exact to the leaf, bigint money included, and anything it cannot compare
 * structurally counts as changed.
 */
import { describe, expect, it } from 'vitest';
import { replaceEqualDeep } from '../src/data/structural-share';

describe('an unchanged result is the same object', () => {
  it('for rows of primitives, bigint money included', () => {
    const prev = [{ id: 'p1', name: 'Cement', unitPriceE4: 620_000_000n, scale: 0, aliases: null }];
    const next = [{ id: 'p1', name: 'Cement', unitPriceE4: 620_000_000n, scale: 0, aliases: null }];
    expect(replaceEqualDeep(prev, next)).toBe(prev);
  });

  it('for nested objects, Maps, Sets and Dates', () => {
    const prev = {
      spec: { code: 'XTS', symbol: '¤', scale: 2 },
      names: new Map([['BAG', 'bag']]),
      tags: new Set(['a']),
      at: new Date(1_700_000_000_000),
    };
    const next = {
      spec: { code: 'XTS', symbol: '¤', scale: 2 },
      names: new Map([['BAG', 'bag']]),
      tags: new Set(['a']),
      at: new Date(1_700_000_000_000),
    };
    expect(replaceEqualDeep(prev, next)).toBe(prev);
  });

  it('for null, undefined and NaN as React would compare them', () => {
    expect(replaceEqualDeep(null, null)).toBe(null);
    expect(replaceEqualDeep(undefined, undefined)).toBe(undefined);
    expect(Number.isNaN(replaceEqualDeep(Number.NaN, Number.NaN))).toBe(true);
  });
});

describe('a changed result is new — and keeps every unchanged part', () => {
  it('a one-minor-unit difference in a bigint is a change', () => {
    const prev = [{ id: 'p1', unitPriceE4: 620_000_000n }];
    const next = [{ id: 'p1', unitPriceE4: 620_000_001n }];
    const out = replaceEqualDeep(prev, next);
    expect(out).not.toBe(prev);
    expect(out[0]!.unitPriceE4).toBe(620_000_001n);
  });

  it('one changed row in a list: a new list, the other rows the previous objects', () => {
    const prev = [
      { id: 'a', qty: 1n },
      { id: 'b', qty: 2n },
      { id: 'c', qty: 3n },
    ];
    const next = [
      { id: 'a', qty: 1n },
      { id: 'b', qty: 5n },
      { id: 'c', qty: 3n },
    ];
    const out = replaceEqualDeep(prev, next);
    expect(out).not.toBe(prev);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).not.toBe(prev[1]);
    expect(out[1]).toStrictEqual(next[1]);
    expect(out[2]).toBe(prev[2]);
    expect(out).toStrictEqual(next);
  });

  it('a row added or removed changes the list', () => {
    const prev = [{ id: 'a' }];
    expect(replaceEqualDeep(prev, [{ id: 'a' }, { id: 'b' }])).not.toBe(prev);
    expect(replaceEqualDeep([{ id: 'a' }, { id: 'b' }], [{ id: 'a' }])).toEqual([{ id: 'a' }]);
  });

  it('a key added, removed or renamed changes the object', () => {
    expect(replaceEqualDeep({ a: 1 }, { a: 1, b: 2 })).toStrictEqual({ a: 1, b: 2 });
    expect(replaceEqualDeep({ a: 1, b: 2 }, { a: 1 })).toStrictEqual({ a: 1 });
    const prev = { a: 1, b: undefined };
    const next = { a: 1, c: undefined };
    const out = replaceEqualDeep(prev, next);
    expect(out).not.toBe(prev);
    expect(Object.keys(out)).toEqual(['a', 'c']);
  });

  it('a Map with a changed value or key is the new Map', () => {
    const prev = new Map([['BAG', 'bag']]);
    expect(replaceEqualDeep(prev, new Map([['BAG', 'sack']]))).not.toBe(prev);
    expect(replaceEqualDeep(prev, new Map([['KG', 'bag']]))).not.toBe(prev);
  });

  it('a different Date is the new Date', () => {
    const prev = new Date(1);
    const next = new Date(2);
    expect(replaceEqualDeep(prev, next)).toBe(next);
  });

  it('an object it cannot compare structurally counts as changed', () => {
    class Box {
      constructor(readonly v: number) {}
    }
    const prev = new Box(1);
    const next = new Box(1);
    expect(replaceEqualDeep(prev, next)).toBe(next);
  });

  it('a type change is a change', () => {
    expect(replaceEqualDeep([1], { 0: 1 })).toEqual({ 0: 1 });
    expect(replaceEqualDeep(1n, 1)).toBe(1);
    expect(replaceEqualDeep('1', 1)).toBe(1);
  });
});
