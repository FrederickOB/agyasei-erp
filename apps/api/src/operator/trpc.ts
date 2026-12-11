/**
 * The operator plane's own tRPC instance, mounted at /operator/trpc.
 *
 * Separate from the tenant router on purpose: a different context (an
 * operator, never a tenant), a different token audience (erp-operator), and
 * no procedure here can be reached with a tenant's credentials. A request
 * that presents ANY credential that is not a valid operator token is refused
 * FORBIDDEN; one with no credential, UNAUTHORIZED.
 */
import { TRPCError, initTRPC } from '@trpc/server';
import superjson from 'superjson';
import type { HlcClock } from '@erp/db';
import type { AdminRunner, TenantRunner } from '../db.js';
import type { IdpAdminClient } from '../identity/idp/types.js';
import type { OperatorIdentity } from './auth.js';

export interface OperatorDeps {
  readonly admin: AdminRunner;
  readonly runner: TenantRunner;
  readonly clock: HlcClock;
  readonly idp?: IdpAdminClient | undefined;
  /** The PWA's public origin — onboarding links point there. */
  readonly publicWebUrl: string;
  readonly idpLog?: ((e: { op: 'link'; tenantId: string; userId: string | null; outcome: string }) => void) | undefined;
}

export interface OperatorContext {
  readonly deps: OperatorDeps;
  readonly operator: OperatorIdentity | null;
  /** Why there is no operator: no credential at all, or one that is not an operator's. */
  readonly refusal: 'none' | 'not_operator';
}

const t = initTRPC.context<OperatorContext>().create({
  transformer: superjson,
  errorFormatter({ shape }) {
    return shape;
  },
});

export const opRouter = t.router;
export const createOperatorCallerFactory = t.createCallerFactory;

export const opProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.operator) {
    if (ctx.refusal === 'not_operator') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'an operator credential is required' });
    }
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'sign in to the operator console' });
  }
  return next({ ctx: { ...ctx, operator: ctx.operator } });
});

export type { TenantRunner };
