/**
 * `setup.checklist` (apps/api/src/routers/setup.ts): what a new business still
 * has to do before it trades. ONLINE ONLY and read-only — counts, never
 * figures. Every step is recomputed by the server on every call; nothing on
 * this device remembers a step as done.
 */
import { apiQuery, asArray, asBoolean, asCount, asRecord, asString, type ApiCallOptions, type ApiResult } from './client';

export interface SetupChecklist {
  readonly tenantStatus: string;
  readonly locations: { readonly done: boolean; readonly outlets: number };
  readonly catalogue: { readonly done: boolean; readonly products: number; readonly priced: number };
  readonly openingStock: { readonly done: boolean; readonly locationsWithStock: number };
  readonly staffAndDevices: {
    readonly done: boolean;
    readonly people: number;
    readonly devices: number;
    readonly sellingDevices: number;
  };
  readonly receiptNumbering: {
    readonly done: boolean;
    readonly missing: readonly { readonly id: string; readonly code: string; readonly name: string }[];
  };
  /** Null from an API older than this step. */
  readonly books: { readonly done: boolean; readonly postableAccounts: number } | null;
  readonly goLive: { readonly done: boolean; readonly ratesInForce: number; readonly unconfirmedTaxCodes: readonly string[] };
}

export function mapChecklist(json: unknown): SetupChecklist {
  const r = asRecord(json, 'setup.checklist');
  const steps = asRecord(r['steps'], 'steps');
  const step = (k: string) => asRecord(steps[k], k);
  const loc = step('locations');
  const cat = step('catalogue');
  const stock = step('openingStock');
  const staff = step('staffAndDevices');
  const rn = step('receiptNumbering');
  const live = step('goLive');
  return {
    tenantStatus: asString(r['tenantStatus'], 'tenantStatus'),
    locations: { done: asBoolean(loc['done'], 'done'), outlets: asCount(loc['outlets'], 'outlets') },
    catalogue: {
      done: asBoolean(cat['done'], 'done'),
      products: asCount(cat['products'], 'products'),
      priced: asCount(cat['priced'], 'priced'),
    },
    openingStock: {
      done: asBoolean(stock['done'], 'done'),
      locationsWithStock: asCount(stock['locationsWithStock'], 'locationsWithStock'),
    },
    staffAndDevices: {
      done: asBoolean(staff['done'], 'done'),
      people: asCount(staff['people'], 'people'),
      devices: asCount(staff['devices'], 'devices'),
      sellingDevices: asCount(staff['sellingDevices'], 'sellingDevices'),
    },
    receiptNumbering: {
      done: asBoolean(rn['done'], 'done'),
      missing: asArray(rn['missing'], 'missing').map((m, i) => {
        const x = asRecord(m, `missing[${i}]`);
        return { id: asString(x['id'], 'id'), code: asString(x['code'], 'code'), name: asString(x['name'], 'name') };
      }),
    },
    books:
      steps['books'] === undefined
        ? null
        : (() => {
            const b = step('books');
            return { done: asBoolean(b['done'], 'done'), postableAccounts: asCount(b['postableAccounts'], 'postableAccounts') };
          })(),
    goLive: {
      done: asBoolean(live['done'], 'done'),
      ratesInForce: asCount(live['ratesInForce'], 'ratesInForce'),
      unconfirmedTaxCodes: asArray(live['unconfirmedTaxCodes'], 'unconfirmedTaxCodes').map((c, i) =>
        asString(c, `unconfirmedTaxCodes[${i}]`),
      ),
    },
  };
}

export const fetchSetupChecklist = (o: ApiCallOptions = {}): Promise<ApiResult<SetupChecklist>> =>
  apiQuery('setup.checklist', undefined, mapChecklist, o);
