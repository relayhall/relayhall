/**
 * A PER-ACCOUNT TTL CACHE WITH SINGLE-FLIGHT (card 38dc2510, V-50).
 *
 * The plugin bridge's `telemetryStats` is a seven-day aggregate that every open
 * Usage Limits page and activity orb polls. It changes slowly, so one Account's
 * answer is computed at most once per TTL and shared only with that SAME
 * Account: the key is the Account id and nothing else is ever consulted, so one
 * Account can never be handed another's figures. While an answer is being
 * computed, a second request for the same Account waits for it instead of
 * starting its own read. A failure is never stored: the next request computes
 * again. Memory is bounded by `maxEntries` (oldest entry evicted first); per
 * process only. A TTL of 0 disables the cache (every call computes).
 */
export interface AccountTtlCache<T> {
  get(accountId: string, compute: () => Promise<T>): Promise<T>;
  clear(): void;
  readonly size: number;
}

export function createAccountTtlCache<T>(options: {
  ttlMs: number;
  maxEntries: number;
  now?: () => number;
}): AccountTtlCache<T> {
  const ttlMs = Math.max(0, Math.floor(options.ttlMs));
  const maxEntries = Math.max(1, Math.floor(options.maxEntries));
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, { value: T; expiresAt: number }>();
  const flights = new Map<string, Promise<T>>();

  function store(accountId: string, value: T): void {
    entries.delete(accountId);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    entries.set(accountId, { value, expiresAt: now() + ttlMs });
  }

  return {
    async get(accountId: string, compute: () => Promise<T>): Promise<T> {
      if (typeof accountId !== 'string' || accountId.length === 0) {
        throw new Error('an Account id is required');
      }
      if (ttlMs === 0) return compute();
      const hit = entries.get(accountId);
      if (hit && hit.expiresAt > now()) return hit.value;
      if (hit) entries.delete(accountId);
      const inFlight = flights.get(accountId);
      if (inFlight) return inFlight;
      const flight = (async () => {
        try {
          const value = await compute();
          store(accountId, value);
          return value;
        } finally {
          flights.delete(accountId);
        }
      })();
      flights.set(accountId, flight);
      return flight;
    },
    clear(): void {
      entries.clear();
      flights.clear();
    },
    get size(): number {
      return entries.size;
    },
  };
}
