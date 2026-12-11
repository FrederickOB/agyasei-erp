/**
 * POST /public/demo-requests — the marketing site's demo form (PR F).
 *
 * Unauthenticated, so it is built to give an abuser nothing:
 * - It writes through platform.submit_demo_request() as the ordinary API role
 *   with NO tenant (the pre-tenant runner). The operator credential never sits
 *   behind this door (migration 0039).
 * - The honeypot, the too-fast check, the database's own limits (5 an hour
 *   per address, 200 a day) and duplicates all answer exactly as a success
 *   does. A bot cannot tell which rule caught it.
 * - The address is never stored: HMAC-SHA-256(pepper, address) only.
 * - The body is never logged; the event says an outcome and nothing else.
 *
 * JSON only (the site is a React app that sends the form itself): 202 when
 * taken, 400 when a field is wrong. Any other content type is refused (415)
 * before the route runs — there is no form parser on this endpoint.
 */
import { createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { demoRequestBody } from '@erp/contracts';
import { uuidv7 } from '@erp/db';
import type { PreTenantRunner } from '../db.js';
import { clientAddress } from '../rate-limit.js';

export type DemoRequestOutcome = 'accepted' | 'duplicate' | 'limited' | 'honeypot' | 'too_fast' | 'invalid' | 'failed';

export interface PublicLeadsOptions {
  /** The marketing site's origin: the only browser origin CORS lets call /public/*. */
  readonly marketingOrigin: string;
  /** HMAC key for the address hash. Secret; at least 32 characters. */
  readonly ipPepper: string;
  /** A form open for less than this was filled by a machine. Default 3 s. */
  readonly minElapsedMs?: number;
  /** Outcome only — never a name, an email, an address or a body. */
  readonly onEvent?: (e: { kind: 'demo_request'; outcome: DemoRequestOutcome }) => void;
}

export function ipHash(pepper: string, address: string): Buffer {
  return createHmac('sha256', pepper).update(address).digest();
}

export async function registerDemoRequestRoute(app: FastifyInstance, preTenant: PreTenantRunner, opts: PublicLeadsOptions): Promise<void> {
  const minElapsed = opts.minElapsedMs ?? 3000;
  const event = (outcome: DemoRequestOutcome) => opts.onEvent?.({ kind: 'demo_request', outcome });

  // An encapsulated plugin, so the small body limit applies to this route alone.
  await app.register(async (scope) => {
    scope.post('/public/demo-requests', { bodyLimit: 16_384 }, async (req: FastifyRequest, reply: FastifyReply) => {
      const answer = (ok: boolean) => {
        reply.header('cache-control', 'no-store');
        return ok ? reply.code(202).send({ ok: true }) : reply.code(400).send({ error: 'bad_request' });
      };

      const parsed = demoRequestBody.safeParse(req.body);
      if (!parsed.success) {
        event('invalid');
        return answer(false);
      }
      const b = parsed.data;
      if (b.website.trim() !== '') {
        event('honeypot');
        return answer(true);
      }
      if (b.elapsedMs !== undefined && b.elapsedMs < minElapsed) {
        event('too_fast');
        return answer(true);
      }

      let outcome: DemoRequestOutcome;
      try {
        const r = await preTenant.withoutTenant((tx) =>
          tx.query<{ outcome: string }>(
            `select platform.submit_demo_request($1, $2, $3, $4, $5, $6, $7, $8, $9) as outcome`,
            [uuidv7(), b.name, b.company, b.email, b.phone ?? null, b.country, b.outletsBand, b.message ?? null, ipHash(opts.ipPepper, clientAddress(req))],
          ),
        );
        const o = r.rows[0]?.outcome;
        outcome = o === 'accepted' || o === 'duplicate' || o === 'limited' ? o : 'failed';
      } catch (err) {
        req.log.error({ error: err instanceof Error ? err.message.split('\n')[0]?.slice(0, 200) : 'unknown' }, 'demo request not stored');
        event('failed');
        return reply.code(503).header('cache-control', 'no-store').send({ error: 'unavailable' });
      }
      event(outcome);
      return answer(true);
    });
  });
}
