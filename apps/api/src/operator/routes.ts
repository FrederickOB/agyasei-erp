/**
 * The operator plane's HTTP surface. Registered only when the plane is on:
 * OPERATOR_SUBJECTS lists someone AND the operator database credential is
 * configured. Otherwise every /operator/* path is a plain 404.
 *
 *   GET  /operator/config    what the console needs to start its OIDC sign-in.
 *   POST /operator/session   code + PKCE verifier + DPoP from the browser key
 *                            → an erp-operator token. Bodies never logged.
 *   *    /operator/trpc/*    the operator router (./router.ts).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { fastifyTRPCPlugin, type CreateFastifyContextOptions } from '@trpc/server/adapters/fastify';
import { operatorSessionRequest } from '@erp/contracts';
import { requestUrl } from '../context.js';
import { IdentityError } from '../identity/service.js';
import type { OperatorAuth, OperatorIdentity } from './auth.js';
import { operatorRouter } from './router.js';
import type { OperatorContext, OperatorDeps } from './trpc.js';

export interface OperatorPlane {
  readonly auth: OperatorAuth;
  readonly deps: OperatorDeps;
  /**
   * The console's origin (OPERATOR_WEB_URL). The ONLY browser origin CORS
   * lets call /operator/* — and it may call nothing else (server.ts).
   */
  readonly webOrigin?: string | undefined;
}

function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export async function registerOperatorRoutes(
  app: FastifyInstance,
  plane: OperatorPlane,
  opts: { publicUrl?: string | undefined },
): Promise<void> {
  const proofOf = (req: FastifyRequest) => ({ method: req.method, url: requestUrl(opts, req), dpop: header(req, 'dpop') });

  app.get('/operator/config', async (_req, reply) => {
    try {
      return reply.header('cache-control', 'no-store').send({ oidc: await plane.auth.config() });
    } catch {
      return reply.code(503).send({ error: 'oidc_unavailable' });
    }
  });

  app.post('/operator/session', async (req, reply) => {
    const parsed = operatorSessionRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request' });
    try {
      const proof = await plane.auth.proveKey(proofOf(req));
      return reply.header('cache-control', 'no-store').send(await plane.auth.signIn(parsed.data, proof));
    } catch (err) {
      if (err instanceof IdentityError) return reply.code(err.status).send(err.toBody());
      throw err;
    }
  });

  await app.register(fastifyTRPCPlugin, {
    prefix: '/operator/trpc',
    trpcOptions: {
      router: operatorRouter,
      createContext: async ({ req }: CreateFastifyContextOptions): Promise<OperatorContext> => {
        const auth = header(req, 'authorization');
        if (!auth) return { deps: plane.deps, operator: null, refusal: 'none' };
        // ANY credential other than a valid operator token is FORBIDDEN here —
        // a tenant's token included, whatever its scheme.
        if (!auth.startsWith('DPoP ')) return { deps: plane.deps, operator: null, refusal: 'not_operator' };
        let operator: OperatorIdentity | null = null;
        try {
          operator = await plane.auth.authenticate(auth.slice('DPoP '.length), proofOf(req));
        } catch (err) {
          if (!(err instanceof IdentityError)) throw err;
        }
        return { deps: plane.deps, operator, refusal: operator ? 'none' : 'not_operator' };
      },
      // Ids and codes only, never the input: a provision carries a name and an email.
      onError({ path, error, ctx }: { path?: string | undefined; error: { code: string; message: string }; ctx?: OperatorContext | undefined }) {
        const fields = { operator_path: path, code: error.code, operator: ctx?.operator?.subject };
        if (error.code === 'INTERNAL_SERVER_ERROR') {
          app.log.error({ ...fields, error: error.message.split('\n')[0]?.slice(0, 300) }, 'operator procedure failed');
        } else {
          app.log.info(fields, 'operator procedure refused');
        }
      },
    },
  });
}
