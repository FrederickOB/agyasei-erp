// @vitest-environment jsdom
/**
 * A LIVE READ RE-RUNS FOR WHAT IT READ — never less, rarely more.
 *
 * `useLiveQuery` used to re-run every read on every change, several at once in
 * a burst, and hand back a new object each time. These prove the narrowing
 * keeps the contract every screen relies on:
 *
 *   · a change to a table the read used re-runs it and the screen sees the
 *     new rows;
 *   · a change to anything else does not re-run it;
 *   · a re-run that finds the same rows hands back the SAME object;
 *   · a burst of changes mid-run costs one more run, not one each — and a
 *     change mid-run to a table it reads is never lost;
 *   · "cannot tell" — an unannounced change, a read naming no table — re-runs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { LocalDb } from '../src/data/db';
import { useLiveQuery } from '../src/data/use-live-query';
import { openTestDb } from './helpers/node-db';

afterEach(cleanup);

/** Let any re-run that is going to happen, happen. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

async function addLine(db: LocalDb, id: string, cartId = 'c1'): Promise<void> {
  await db.execute('INSERT INTO cart_line (id, cart_id, seq) VALUES (?, ?, 1)', [id, cartId]);
  db.changes.notify();
}

async function touchPrintQueue(db: LocalDb, id: string): Promise<void> {
  await db.execute("INSERT INTO local_print_queue (id, sale_id, state) VALUES (?, ?, 'pending')", [id, id]);
  db.changes.notify();
}

function linesOf(cartId: string) {
  return async (d: LocalDb): Promise<{ id: string }[]> => {
    const rows = await d.getAll('SELECT id FROM cart_line WHERE cart_id = ? ORDER BY id', [cartId]);
    return rows.map((r) => ({ id: String(r['id']) }));
  };
}

describe('what a live read re-runs for', () => {
  it('re-runs when a table it read changes, and the screen gets the new rows', async () => {
    const db = openTestDb();
    const run = vi.fn(linesOf('c1'));
    const { result } = renderHook(() => useLiveQuery(db, run, []));
    await waitFor(() => expect(result.current).toEqual([]));
    await addLine(db, 'l1');
    await waitFor(() => expect(result.current).toEqual([{ id: 'l1' }]));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not re-run for a change to a table it never read', async () => {
    const db = openTestDb();
    const run = vi.fn(linesOf('c1'));
    renderHook(() => useLiveQuery(db, run, []));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await touchPrintQueue(db, 'q1');
    await touchPrintQueue(db, 'q2');
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('hands back the same object when a re-run finds the same rows', async () => {
    const db = openTestDb();
    await addLine(db, 'l1');
    const { result } = renderHook(() => useLiveQuery(db, linesOf('c1'), []));
    await waitFor(() => expect(result.current).toEqual([{ id: 'l1' }]));
    const first = result.current;
    // Same table, another cart: the read re-runs and finds what it had.
    await addLine(db, 'other', 'c2');
    await settle();
    expect(result.current).toBe(first);
  });

  it('re-runs for "everything": the trading day turning, or a change nobody named', async () => {
    const db = openTestDb();
    const run = vi.fn(linesOf('c1'));
    renderHook(() => useLiveQuery(db, run, []));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    act(() => db.changes.notifyAll());
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    act(() => db.changes.notify()); // nothing recorded: cannot tell, so everything
    await waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  });

  it('a read that names no table it can tell depends on everything', async () => {
    const db = openTestDb();
    const run = vi.fn(async (d: LocalDb) => (await d.getAll('SELECT 1 AS one')).length);
    renderHook(() => useLiveQuery(db, run, []));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await touchPrintQueue(db, 'q1');
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  });

  it('remembers every table any run read, so a branch not taken this time still counts', async () => {
    const db = openTestDb();
    let call = 0;
    const run = vi.fn(async (d: LocalDb) => {
      call += 1;
      // First run reads the lines; every later run reads only the cart.
      await d.getAll(call === 1 ? 'SELECT id FROM cart_line' : 'SELECT id FROM cart');
      return call;
    });
    renderHook(() => useLiveQuery(db, run, []));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await addLine(db, 'l1');
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    await addLine(db, 'l2');
    await waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  });
});

describe('one run at a time', () => {
  /** A read that can be held mid-flight, after it has read. */
  function heldRead() {
    let hold = false;
    let release: (() => void) | null = null;
    const run = vi.fn(async (d: LocalDb) => {
      const rows = await linesOf('c1')(d);
      if (hold) await new Promise<void>((resolve) => (release = resolve));
      return rows;
    });
    return {
      run,
      holdNext: () => (hold = true),
      release: () => {
        hold = false;
        release?.();
      },
    };
  }

  it('a burst of changes mid-run costs one more run — and the last change is on screen', async () => {
    const db = openTestDb();
    const read = heldRead();
    const { result } = renderHook(() => useLiveQuery(db, read.run, []));
    await waitFor(() => expect(read.run).toHaveBeenCalledTimes(1));
    read.holdNext();
    await addLine(db, 'l1');
    await waitFor(() => expect(read.run).toHaveBeenCalledTimes(2));
    for (const id of ['l2', 'l3', 'l4', 'l5', 'l6']) await addLine(db, id);
    await settle();
    expect(read.run).toHaveBeenCalledTimes(2); // still one in flight, none queued beside it
    act(() => read.release());
    await waitFor(() =>
      expect(result.current).toEqual([{ id: 'l1' }, { id: 'l2' }, { id: 'l3' }, { id: 'l4' }, { id: 'l5' }, { id: 'l6' }]),
    );
    expect(read.run).toHaveBeenCalledTimes(3);
  });

  it('a change mid-run to a table it does not read costs nothing', async () => {
    const db = openTestDb();
    const read = heldRead();
    renderHook(() => useLiveQuery(db, read.run, []));
    await waitFor(() => expect(read.run).toHaveBeenCalledTimes(1));
    read.holdNext();
    await addLine(db, 'l1');
    await waitFor(() => expect(read.run).toHaveBeenCalledTimes(2));
    await touchPrintQueue(db, 'q1');
    act(() => read.release());
    await settle();
    expect(read.run).toHaveBeenCalledTimes(2);
  });
});
