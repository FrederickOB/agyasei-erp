/**
 * `refusalForLog`: a device write's refusal, said in the API's log without
 * the tenant data the log must never carry (src/logging.ts, CLAUDE.md §2.1).
 * Ids and words survive; amounts, dates, receipt numbers and quoted input do
 * not.
 */
import { describe, expect, it } from 'vitest';
import { refusalForLog } from '../src/logging.js';

const LOCATION = '01930000-0000-7000-8000-00000000a001';

describe('refusalForLog', () => {
  it('keeps the reason and the ids, and masks the amounts', () => {
    expect(
      refusalForLog(
        `FORBIDDEN: PERMISSION_BOUND_EXCEEDED: sale.record.credit at ${LOCATION} is bounded at 500000 minor units; this act is 1860000`,
      ),
    ).toBe(
      `FORBIDDEN: PERMISSION_BOUND_EXCEEDED: sale.record.credit at ${LOCATION} is bounded at # minor units; this act is #`,
    );
  });

  it('leaves a sentence with no values alone', () => {
    expect(refusalForLog('PRECONDITION_FAILED: customer has no credit account')).toBe(
      'PRECONDITION_FAILED: customer has no credit account',
    );
    expect(refusalForLog('PRECONDITION_FAILED: credit account is SUSPENDED')).toBe(
      'PRECONDITION_FAILED: credit account is SUSPENDED',
    );
  });

  it('masks dates, decimals and receipt numbers', () => {
    expect(refusalForLog('PRECONDITION_FAILED: no VAT rate in force on 2026-12-07, total 1,860.00, receipt R-0042')).toBe(
      'PRECONDITION_FAILED: no VAT rate in force on #-#-#, total #, receipt R-#',
    );
  });

  it('masks quoted input, which is where a caller’s own text would appear', () => {
    expect(refusalForLog(`BAD_REQUEST: invalid enum value, received 'Kofi Buildings'`)).toBe(
      'BAD_REQUEST: invalid enum value, received …',
    );
    expect(refusalForLog('BAD_REQUEST: expected "Ama Hardware" to be absent')).toBe(
      'BAD_REQUEST: expected … to be absent',
    );
  });

  it('keeps the first line only — a database error’s DETAIL carries row values', () => {
    expect(
      refusalForLog(
        'INTERNAL_SERVER_ERROR: duplicate key value violates unique constraint "sale_receipt_uq"\nDETAIL: Key (receipt_no)=(R-0042) already exists.',
      ),
    ).toBe('INTERNAL_SERVER_ERROR: duplicate key value violates unique constraint …');
  });

  it('is capped', () => {
    expect(refusalForLog(`CONFLICT: ${'x'.repeat(1000)}`).length).toBe(300);
  });
});
