/**
 * The marketing site's one write: POST /public/demo-requests (PR F).
 *
 * The site (apps/marketing) validates with this same schema before it sends
 * the JSON, so the visitor sees the API's own rules. Blank strings mean "not
 * given".
 *
 * `website` is a honeypot (hidden from people; bots fill it) and `elapsedMs`
 * is how long the form was open. Neither is stored.
 */
import { z } from 'zod';

const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

export const OUTLET_BANDS = ['1', '2-5', '6-20', '21+'] as const;
export type OutletBand = (typeof OUTLET_BANDS)[number];

export const demoRequestBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    company: z.string().trim().min(1).max(200),
    email: z.string().trim().toLowerCase().email().max(254),
    phone: z.preprocess(blankToUndefined, z.string().trim().min(5).max(32).optional()),
    country: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}$/, 'a two-letter country code'),
    outletsBand: z.enum(OUTLET_BANDS),
    message: z.preprocess(blankToUndefined, z.string().trim().max(2000).optional()),
    /** Honeypot. A person leaves it empty. */
    website: z.preprocess((v) => (v === undefined ? '' : v), z.string().max(500)),
    /** Milliseconds the form was open, measured by the page. */
    elapsedMs: z.preprocess(blankToUndefined, z.coerce.number().int().min(0).max(86_400_000).optional()),
  })
  .strict();
export type DemoRequestBody = z.infer<typeof demoRequestBody>;
