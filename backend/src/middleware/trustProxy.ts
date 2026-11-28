import { canonicalAddress, configuredProxyAddresses, isTrustedPeer } from './loginRateLimit';

/**
 * Express's `trust proxy` setting (W140 (d), card a4ee4a62).
 *
 * `TRUST_PROXY_HOPS` alone trusts hops by COUNT: at 2, the second hop back is
 * believed whoever wrote it. The edge proxy writes it for a request that came
 * through the edge, but a caller that reaches the frontend port directly
 * writes it too, in its own X-Forwarded-For, so it chooses the address the
 * backend records: its API rate-limit bucket, the login throttle's key and the
 * address in audit rows.
 *
 * `TRUSTED_EDGE_PROXY_IPS` (deployment configuration; a comma-separated list of
 * addresses; IPv6 in any spelling) turns the count into a ceiling and trusts by ADDRESS:
 *
 *  - hop 0, the socket peer, only when it is a trusted peer as the login
 *    throttle already defines it (`isTrustedPeer`: `TRUSTED_PROXY_IPS`, then
 *    `TRUSTED_PROXY_HOSTS`, then loopback and the docker bridge ranges);
 *  - every further hop below `TRUST_PROXY_HOPS` only when the address that
 *    hop names is one of the configured edge addresses.
 *
 * Express walks from the socket outward and takes the first address it does
 * not trust, so a forged entry on the left of the chain is never reached: the
 * frontend's own entry for a direct caller is not an edge address and becomes
 * the recorded client.
 *
 * With `TRUSTED_EDGE_PROXY_IPS` unset or empty the setting is exactly the hop
 * count it always was. An entry that is not an IP address is dropped; when
 * nothing valid remains no edge is trusted (only hop 0), which collapses keys
 * onto the edge rather than letting a caller choose them.
 */
export type TrustProxySetting = number | ((address: string, hop: number) => boolean);

// One spelling per address and one list parser, shared with the first-hop pin
// (`TRUSTED_PROXY_IPS`) so both lists compare an IPv4 entry with its mapped form.
export { canonicalAddress };

export function configuredEdgeProxyAddresses(raw: string | undefined): Set<string> | null {
  return configuredProxyAddresses(raw, 'TRUSTED_EDGE_PROXY_IPS');
}

export function trustProxySetting(env: NodeJS.ProcessEnv = process.env): TrustProxySetting {
  // Unchanged from server.ts before W140 (d): unset or not a number = 1.
  const trustProxyHops = Number(env.TRUST_PROXY_HOPS);
  const hops = Number.isFinite(trustProxyHops) ? trustProxyHops : 1;
  const edges = configuredEdgeProxyAddresses(env.TRUSTED_EDGE_PROXY_IPS);
  if (edges === null) return hops;
  return (address: string, hop: number): boolean => {
    if (hop >= hops) return false;
    if (hop === 0) return isTrustedPeer(address);
    return edges.has(canonicalAddress(address));
  };
}
