/**
 * The ingress a request came through, for the audit ledger's `transport`
 * column (CLI step-up design §8; slice CS-2, review round 2).
 *
 * §8: "`cli` iff authenticated by an act session; `mcp` from MCP provenance;
 * `api` otherwise". The value is SERVER-DERIVED at the two ingresses and
 * never read from a header or a body:
 *
 *   * the REST ingress: one pathless middleware in `server.ts`, registered
 *     before every route, runs the request under `api`
 *     (`REST_TRANSPORT_STAMP`);
 *   * the MCP ingress: the `/mcp` route and the in-process MCP
 *     authentication (`mcpAuthMiddleware`, the seam that stamps
 *     `MCP_TRANSPORT_STAMP`) run under `mcp`, overriding the outer `api`.
 *
 * `AuditService.record` reads it in ONE place, so no audit writer changes. A
 * `cli_session` row takes `cli` from the act session instead. A row written
 * outside any request (a sweep, a startup task) and every `system` actor row
 * stays NULL: it came through no door. It is never an authority input.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';

export type IngressTransport = 'api' | 'mcp';

const storage = new AsyncLocalStorage<IngressTransport>();

export function runWithIngressTransport<T>(transport: IngressTransport, fn: () => T): T {
  return storage.run(transport, fn);
}

/** The ingress of the request this code runs inside, or undefined outside every request. */
export function currentIngressTransport(): IngressTransport | undefined {
  return storage.getStore();
}

/** Express middleware: the rest of the request runs under `transport`. */
export function ingressTransportMiddleware(transport: IngressTransport) {
  return (_req: Request, _res: Response, next: NextFunction): void => {
    storage.run(transport, next);
  };
}
