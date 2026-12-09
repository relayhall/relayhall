import { useEffect, useRef, useState } from 'react';
import { useMyPrincipal } from './usePrincipals';
import { usePlugins } from '../contexts/PluginContext';
import { fetchAdministeredPlugins } from '../utils/pluginSettingsApi';
import { AdminNavAudience, adminAudienceFrom, offersDeploymentPluginSetting } from '../config/adminNavigation';

/**
 * DOES THE BOARD ADMIT THIS SESSION TO PLUGIN ADMINISTRATION? (card 5f1e5cdb,
 * slice ADM-S1; design correction K3.)
 *
 * The gate is the board's own — an admin or operator login session, and an
 * orchestrator is refused — and the dashboard mirrors no such list. So the
 * shell asks once, exactly as the plugin administration panel does: 200 means
 * admitted, and any other outcome (401, 403, a server error, no network) means
 * not (design 5.1 rule 6, fail closed).
 */
export function usePluginAdminProbe(enabled = true): { admitted: boolean; loading: boolean } {
  const [state, setState] = useState<{ admitted: boolean; loading: boolean }>({ admitted: false, loading: true });
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    fetchAdministeredPlugins().then(
      () => { if (!cancelled) setState({ admitted: true, loading: false }); },
      () => { if (!cancelled) setState({ admitted: false, loading: false }); },
    );
    return () => { cancelled = true; };
  }, [enabled]);
  return state;
}

/**
 * THE AUTOMATIC RE-ASK AFTER A FAILED IDENTITY READ (beta.169 rehearsal F1,
 * review l29 R1 B1). One refused `GET /principals/me` (the API-wide limiter's
 * 429, a 502/503 while the backend restarts, a dropped connection) must not
 * need a click. The shell asks again by itself at most
 * `ADMIN_IDENTITY_AUTO_RETRIES` times per mount, each no sooner than the
 * answer's `Retry-After` and no sooner than its own back-off, and not at all
 * when `Retry-After` is longer than `ADMIN_IDENTITY_RETRY_MAX_WAIT_MS`: it
 * cannot feed the limiter that refused it. After that, only the Retry button
 * asks again.
 */
export const ADMIN_IDENTITY_AUTO_RETRIES = 2;
export const ADMIN_IDENTITY_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
export const ADMIN_IDENTITY_RETRY_MAX_WAIT_MS = 60_000;

/** The wait before automatic re-ask number `attempt` (0-based), or null for none. */
export function adminIdentityRetryDelayMs(attempt: number, retryAfterMs: number | null): number | null {
  if (attempt < 0 || attempt >= ADMIN_IDENTITY_AUTO_RETRIES) return null;
  if (retryAfterMs !== null && retryAfterMs > ADMIN_IDENTITY_RETRY_MAX_WAIT_MS) return null;
  return Math.max(retryAfterMs ?? 0, ADMIN_IDENTITY_RETRY_DELAYS_MS[attempt]);
}

function useBoundedIdentityRetry(failed: boolean, reload: () => void, retryAfterMs: number | null): void {
  const attempts = useRef(0);
  useEffect(() => {
    if (!failed) return undefined;
    const delay = adminIdentityRetryDelayMs(attempts.current, retryAfterMs);
    if (delay === null) return undefined;
    const timer = setTimeout(() => {
      attempts.current += 1;
      reload();
    }, delay);
    return () => clearTimeout(timer);
  }, [failed, reload, retryAfterMs]);
}

/**
 * THE ADMINISTRATION AUDIENCE, computed once by the shell (design 3.1) from
 * `GET /principals/me`, the plugin-admin probe and the plugin registry. The
 * sidebar's one Administration link and Plugin settings ask the same question
 * the same way (slice ADM-S4). It is
 * `loading` until all three have answered, so no guard decides on a partial
 * answer and no page-specific state shows while they are pending (design 5.3).
 *
 * `failed` is the identity read's own failure (a network error or a non-404
 * error status), and `reload` asks again (card 94e78d19, slice ADM-S3, review
 * R1 N1). The audience it leaves behind is empty, so every guard stays closed;
 * the shell uses the flag only to say the read failed and offer a retry.
 */
export function useAdminAudience(): { audience: AdminNavAudience; loading: boolean; failed: boolean; reload: () => void } {
  const { me, scopes, settingsSurfaces, pluginAdministrator, loading: principalLoading, failed, reload, retryAfterMs } = useMyPrincipal();
  // E1191 (R-10): a board that answers `pluginAdministrator` on
  // `GET /principals/me` (the same predicate `GET /plugin-admin` applies) is
  // not asked again, so a member's console no longer shows a red 403 on every
  // page. Only a board without the field (or an identity read that found no
  // principal) is probed, once the identity read has settled. A FAILED identity
  // read is not probed: its audience stays empty and every guard closed, and
  // the re-ask below probes, if it must, after the identity answers.
  const answered = typeof pluginAdministrator === 'boolean';
  const probe = usePluginAdminProbe(!principalLoading && !failed && !answered);
  const pluginAdmin = answered ? pluginAdministrator : (!failed && probe.admitted);
  const pluginAdminLoading = answered || failed ? false : (Boolean(principalLoading) || probe.loading);
  const { plugins, loading: pluginsLoading } = usePlugins();
  const ask = reload ?? NO_RELOAD;
  useBoundedIdentityRetry(Boolean(failed), ask, typeof retryAfterMs === 'number' ? retryAfterMs : null);
  return {
    // Slice ADM-S4: "a deployment plugin setting offered" (design Q-C, D),
    // read from the registry the server filters per Account.
    audience: adminAudienceFrom({ me, scopes, settingsSurfaces }, pluginAdmin, offersDeploymentPluginSetting(plugins ?? [])),
    loading: Boolean(principalLoading) || pluginAdminLoading || Boolean(pluginsLoading),
    failed: Boolean(failed),
    reload: ask,
  };
}

const NO_RELOAD = (): void => {};
