/**
 * Request logging that cannot carry tenant data.
 *
 * Fastify's default request serializer logs the full URL — and a tRPC query
 * puts its INPUT in the query string (`/trpc/credit.search?input=…`), which
 * for this API is customer names, receipt numbers, amounts. So the path is
 * logged without its query string, headers are not logged at all (the
 * Authorization header is a bearer credential), bodies are never logged, and
 * the remote address is left to the edge proxy's own logs.
 *
 * What a line DOES carry: method, path, status, timing, a request id, and —
 * on errors — the tRPC path, error code and the tenant id from the verified
 * token. Ids at most (CLAUDE.md §2.1; the work-package rule).
 */
import type { FastifyServerOptions } from 'fastify';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** An id (kept), or a value: a quoted string or a number, date or amount (masked). */
const ID_OR_VALUE = new RegExp(`(${UUID})|'[^']*'|"[^"]*"|\\d+(?:[.,:]\\d+)*`, 'gi');

/**
 * A refusal sentence, fit for a log line under the rule above: its first
 * line only, ids and words kept, and every value masked — numbers (amounts,
 * dates, quantities, receipt numbers) become `#`, quoted strings `…`.
 *
 * "sale.record.credit at <location id> is bounded at # minor units; this act
 * is #" still says why a write is stuck, which is the point: a per-op refusal
 * is an HTTP 200 carrying a rejected ack, so without this line the reason
 * was visible only on the device that sent it.
 */
export function refusalForLog(reason: string, max = 300): string {
  const line = reason.split('\n', 1)[0] ?? '';
  return line
    .replace(ID_OR_VALUE, (match: string, id: string | undefined) =>
      id !== undefined ? id : match.startsWith("'") || match.startsWith('"') ? '…' : '#',
    )
    .slice(0, max);
}

export function pathOnly(url: string | undefined): string {
  if (!url) return '';
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

type LoggerOptions = Exclude<FastifyServerOptions['logger'], boolean | undefined>;

export function productionLoggerOptions(level: string): LoggerOptions {
  return {
    level,
    // Belt and braces: even if a future log call passes a request object or
    // headers explicitly, these paths are censored.
    redact: {
      paths: [
        'req.headers',
        'headers',
        'authorization',
        '*.authorization',
        'body',
        '*.body',
        'input',
        '*.input',
      ],
      censor: '[redacted]',
    },
    serializers: {
      req(request: { method?: string; url?: string; id?: string }) {
        return { method: request.method, path: pathOnly(request.url), reqId: request.id };
      },
      res(reply: { statusCode?: number }) {
        return { statusCode: reply.statusCode };
      },
    },
  } as LoggerOptions;
}
