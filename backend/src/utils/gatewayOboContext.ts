/**
 * Request-scoped AsyncLocalStorage context for authenticated messaging gateway
 * On-Behalf-Of (`gateway_obo`) execution (F8 §2.7 / §2.9, E743(4)).
 */
import { AsyncLocalStorage } from 'async_hooks';

export type GatewayVenueKind = 'dm' | 'group_dm' | 'channel' | 'thread' | 'room';

export interface GatewayOboContext {
  gatewayServiceId: string;
  gatewaySlug: string;
  gatewayPrincipalId: string;
  subjectAccountId: string;
  subjectHandle: string;
  credentialId: string;
  sourceCredentialId: string;
  installationId: string;
  identityLinkId: string;
  venueBindingId: string | null;
  platformProvider: string;
  workspaceId: string;
  venueKind: GatewayVenueKind;
  venueExternalId: string;
  venueRef: string;
  projectFilterIds: string[] | null;
  scopesInForce: string[];
  transport: 'api' | 'mcp';
}

export interface GatewayViaSummary {
  serviceId: string;
  slug: string;
  provider: string;
  venueKind: string;
}

export interface GatewayStreamViaMetadata {
  gatewayServiceId: string;
  gatewaySlug: string;
  provider: string;
  venueKind: string;
}

const gatewayOboStorage = new AsyncLocalStorage<GatewayOboContext>();

export function runInGatewayOboContext<T>(ctx: GatewayOboContext, fn: () => T): T {
  return gatewayOboStorage.run(ctx, fn);
}

export function currentGatewayOboContext(): GatewayOboContext | null {
  return gatewayOboStorage.getStore() ?? null;
}

export function gatewayViaSummary(ctx: GatewayOboContext | null = currentGatewayOboContext()): GatewayViaSummary | null {
  if (!ctx) return null;
  return {
    serviceId: ctx.gatewayServiceId,
    slug: ctx.gatewaySlug,
    provider: ctx.platformProvider,
    venueKind: ctx.venueKind,
  };
}

export function gatewayStreamMetadata(ctx: GatewayOboContext | null = currentGatewayOboContext()): GatewayStreamViaMetadata | null {
  if (!ctx) return null;
  return {
    gatewayServiceId: ctx.gatewayServiceId,
    gatewaySlug: ctx.gatewaySlug,
    provider: ctx.platformProvider,
    venueKind: ctx.venueKind,
  };
}

/**
 * Strip caller-forged `viaGateway` keys from stream metadata and, when executing
 * inside an authentic `gateway_obo` request context, stamp server-derived provenance.
 */
export function applyGatewayStreamMetadata(
  metadata: Record<string, unknown> | undefined | null,
  ctx: GatewayOboContext | null = currentGatewayOboContext(),
): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...(metadata ?? {}) };
  delete clean.viaGateway;
  delete clean.via_gateway;
  delete clean.viaGatewayServiceId;
  delete clean.via_gateway_service_id;
  const stamp = gatewayStreamMetadata(ctx);
  if (stamp) clean.viaGateway = stamp;
  return clean;
}

/**
 * Strip caller-forged `viaGateway` keys from `feed_events` payload and stamp
 * server-derived provenance when running inside `gateway_obo`.
 */
export function applyGatewayFeedPayload(
  payload: Record<string, unknown> | undefined | null,
  ctx: GatewayOboContext | null = currentGatewayOboContext(),
): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...(payload ?? {}) };
  delete clean.viaGateway;
  delete clean.via_gateway;
  const stamp = gatewayViaSummary(ctx);
  if (stamp) clean.viaGateway = stamp;
  return clean;
}
