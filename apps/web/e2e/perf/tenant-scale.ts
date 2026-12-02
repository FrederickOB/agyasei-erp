/**
 * A download at the scale tenant #1 will actually run at — not the 21-product
 * fixture the functional tests use, which is sized for reading a failure, not
 * for timing one.
 *
 *   219 products in 14 categories (the catalogue template's size), each sold in
 *   a default unit and ~40% also in a bulk unit; THREE price lists with three
 *   years of price history and quantity breaks (~2,300 price rows); 25 locations
 *   (the ten-year network) with a stock snapshot per product per location
 *   (5,475 rows); 400 customers, 150 of them on credit.
 *
 * Only the COUNTER list covers this device's location, so the price-list gate
 * resolves exactly as it does in the functional fixture; the other two lists
 * are rows the catalogue query has to look past, which is the point.
 *
 * Built on the functional fixture (support/download.ts) and replacing its
 * catalogue tables, so jurisdiction, tender methods and the device's own
 * location stay exactly what the functional tests prove work.
 */
import identity from '../support/identity.json' with { type: 'json' };
import { downloadFixture, type DownloadFixture } from '../support/download';

type Cell = string | number | null;
type Row = Record<string, Cell>;

const T = identity.tenantId;
const STAMP = '2026-11-01T00:00:00.000Z';

/** Deterministic ids in a range the functional fixture does not use (…-9xxx-…). */
function sid(kind: number, n: number): string {
  return `01930000-0000-7000-9${String(kind).padStart(3, '0')}-${String(n).padStart(12, '0')}`;
}

function base(): Row {
  return { tenant_id: T, hlc: null, updated_at: STAMP };
}

const UOMS: readonly { code: string; name: string; scale: number }[] = [
  { code: 'BAG', name: 'bag', scale: 0 },
  { code: 'LEN', name: 'length', scale: 0 },
  { code: 'KG', name: 'kg', scale: 3 },
  { code: 'SHT', name: 'sheet', scale: 0 },
  { code: 'PC', name: 'piece', scale: 0 },
  { code: 'M', name: 'metre', scale: 2 },
  { code: 'TIN', name: 'tin', scale: 0 },
  { code: 'BDL', name: 'bundle', scale: 0 },
  { code: 'PLT', name: 'pallet', scale: 0 },
];

const CATEGORIES = [
  'Binders', 'Steel', 'Roofing', 'Timber', 'Fixings', 'Finishes', 'Plumbing',
  'Electrical', 'Tiles', 'Doors', 'Tools', 'Sanitary', 'Blocks', 'Hardware',
];

const NOUNS = ['sheet', 'bar', 'pipe', 'board', 'nail', 'paint', 'tile', 'cable', 'hinge', 'block', 'valve', 'screw'];
const SIZES = ['10mm', '12mm', '16mm', '20mm', '25mm', '32mm', '50mm', '2"', '3"', '4"', '6m', '12m'];

export const PRODUCT_COUNT = 219;
export const LOCATION_COUNT = 25;

export function tenantScaleFixture(): DownloadFixture {
  const fn = downloadFixture();
  const uomId = (code: string): string => sid(1, UOMS.findIndex((u) => u.code === code) + 1);
  const catId = (i: number): string => sid(2, i + 1);
  const productId = (i: number): string => sid(10, i + 1);
  const sellUnits = ['BAG', 'LEN', 'KG', 'SHT', 'PC', 'M', 'TIN'];

  const products: Row[] = [];
  const productUoms: Row[] = [];
  const items: Row[] = [];
  let uomRow = 0;
  let itemRow = 0;

  const otherLists = [sid(3, 1), sid(3, 2)];
  const lists = [identity.priceListId, ...otherLists];
  // Three years of price history: two closed windows and the one in force.
  const windows: readonly [string, string | null][] = [
    ['2024-01-01', '2025-01-01'],
    ['2025-01-01', '2026-01-01'],
    ['2026-01-01', null],
  ];

  for (let i = 0; i < PRODUCT_COUNT; i += 1) {
    const cat = i % CATEGORIES.length;
    const unit = sellUnits[i % sellUnits.length]!;
    const name = `${CATEGORIES[cat]} ${NOUNS[i % NOUNS.length]} ${SIZES[(i * 7) % SIZES.length]} no.${String(i + 1).padStart(3, '0')}`;
    products.push({
      ...base(),
      id: productId(i),
      sku_code: `SKU-${String(i + 1).padStart(4, '0')}`,
      name,
      aliases: null,
      category_id: catId(cat),
      stocking_uom_id: uomId(unit),
      tax_code: null,
      stock_tracking: 'STOCKED',
      is_sellable: 1,
      is_purchasable: 1,
    });
    productUoms.push({
      ...base(),
      id: sid(11, (uomRow += 1)),
      product_id: productId(i),
      uom_id: uomId(unit),
      factor_num: 1,
      factor_den: 1,
      can_sell: 1,
      can_buy: 1,
      is_default_sell: 1,
      tolerance_bp: 0,
      sort_order: 0,
    });
    const bulk = i % 5 < 2 ? (i % 2 === 0 ? 'BDL' : 'PLT') : null;
    if (bulk !== null) {
      productUoms.push({
        ...base(),
        id: sid(11, (uomRow += 1)),
        product_id: productId(i),
        uom_id: uomId(bulk),
        factor_num: 20,
        factor_den: 1,
        can_sell: 1,
        can_buy: 1,
        is_default_sell: 0,
        tolerance_bp: 0,
        sort_order: 1,
      });
    }
    const priceMinor = 500 + ((i * 7919) % 60_000);
    for (const [li, list] of lists.entries()) {
      for (const [wi, [from, to]] of windows.entries()) {
        const minor = Math.round(priceMinor * (0.85 + 0.05 * wi) * (1 - 0.05 * li));
        items.push({
          ...base(),
          id: sid(12, (itemRow += 1)),
          price_list_id: list,
          product_id: productId(i),
          uom_id: uomId(unit),
          unit_price_e4: `${minor}0000`,
          min_qty: 0,
          effective_from: from,
          effective_to: to,
        });
      }
      if (bulk !== null) {
        items.push({
          ...base(),
          id: sid(12, (itemRow += 1)),
          price_list_id: list,
          product_id: productId(i),
          uom_id: uomId(bulk),
          unit_price_e4: `${priceMinor * 18}0000`,
          min_qty: 0,
          effective_from: '2026-01-01',
          effective_to: null,
        });
      }
    }
    if (i % 10 < 3) {
      // A quantity break on the counter's own list: the counter shows the
      // price for ONE, so this row must lose the ordering, every time.
      items.push({
        ...base(),
        id: sid(12, (itemRow += 1)),
        price_list_id: identity.priceListId,
        product_id: productId(i),
        uom_id: uomId(unit),
        unit_price_e4: `${Math.round(priceMinor * 0.9)}0000`,
        min_qty: 10,
        effective_from: '2026-01-01',
        effective_to: null,
      });
    }
  }

  const locations: Row[] = [...(fn.tables['location'] ?? [])];
  for (let n = locations.length; n < LOCATION_COUNT; n += 1) {
    locations.push({
      ...base(),
      id: sid(4, n + 1),
      code: `OUT-${String(n + 1).padStart(2, '0')}`,
      name: `Outlet ${String(n + 1)}`,
      kind: 'OUTLET',
      location_type_id: null,
      parent_id: null,
      is_active: 1,
      timezone: 'UTC',
    });
  }

  const stock: Row[] = [];
  for (const [li, loc] of locations.entries()) {
    for (let i = 0; i < PRODUCT_COUNT; i += 1) {
      stock.push({
        id: sid(13, li * PRODUCT_COUNT + i + 1),
        product_id: productId(i),
        location_id: String(loc['id']),
        qty_scaled: String(((i * 31 + li * 17) % 400) * 10 ** UOMS[i % 7]!.scale),
        as_of: STAMP,
      });
    }
  }

  const customers: Row[] = [];
  const accounts: Row[] = [];
  for (let c = 0; c < 400; c += 1) {
    const credit = c % 8 < 3;
    customers.push({
      ...base(),
      id: sid(20, c + 1),
      code: `C${String(c + 1).padStart(4, '0')}`,
      name: `Customer ${String(c + 1).padStart(3, '0')} Building Works`,
      phone: `0240${String(100000 + c)}`,
      is_credit_customer: credit ? 1 : 0,
    });
    if (credit) {
      accounts.push({
        ...base(),
        id: sid(21, c + 1),
        customer_id: sid(20, c + 1),
        credit_limit_minor: '500000',
        terms_days: 30,
        facility_fee_bp_per_month: 0,
        status: 'ACTIVE',
        created_at: STAMP,
      });
    }
  }

  return {
    tables: {
      ...fn.tables,
      location: locations,
      price_list: [
        ...(fn.tables['price_list'] ?? []),
        // Lists for ANOTHER outlet: rows this counter's catalogue must look past.
        ...otherLists.map((id, n) => ({
          ...base(),
          id,
          code: n === 0 ? 'WHOLESALE' : 'CONTRACTOR',
          name: n === 0 ? 'Wholesale' : 'Contractor',
          is_tax_inclusive: 1,
          currency_code: 'XTS',
          priority: 20 + n,
          location_id: identity.otherLocationId,
          effective_from: '2020-01-01',
          effective_to: null,
        })),
      ],
      unit_of_measure: UOMS.map((u, n) => ({
        ...base(),
        id: sid(1, n + 1),
        code: u.code,
        name: u.name,
        dimension: null,
        qty_scale: u.scale,
      })),
      product_category: CATEGORIES.map((name, n) => ({
        ...base(),
        id: catId(n),
        code: name.toUpperCase(),
        name,
        parent_id: null,
      })),
      product: products,
      product_uom: productUoms,
      price_list_item: items,
      stock_snapshot: stock,
      customer: customers,
      customer_account: accounts,
    },
  };
}
