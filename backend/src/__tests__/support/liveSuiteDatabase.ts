/**
 * The one rule for how a live PostgreSQL suite decides between running,
 * skipping and failing, for the suites that may be picked up by a plain jest
 * run (their static halves belong to the fast tier).
 *
 * - A target is accepted only if it is a PostgreSQL URL that is not one of the
 *   named environments and is either a local database whose name says it is a
 *   test database, or the CI service database on the CI service host.
 * - A suite skips only when nothing live was asked for.
 * - A suite FAILS when a live database was asked for and cannot be used: the
 *   full tier sets RELAYHALL_LIVE_REQUIRED, and an explicit
 *   RELAYHALL_TEST_DB_URL is a request in itself. The failure names the
 *   database only; the URL, its host and its password are never printed.
 */

const NAMED_ENVIRONMENTS = ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'];
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]', '::1'];

export type LiveEnv = Record<string, string | undefined>;

export function liveDatabaseName(rawUrl: string | undefined): string {
  try { return decodeURIComponent(new URL(rawUrl || '').pathname.replace(/^\/+/, '')); } catch { return ''; }
}

export function liveDatabaseAccepted(rawUrl: string | undefined, env: LiveEnv = process.env): boolean {
  let parsed: URL;
  try { parsed = new URL(rawUrl || ''); } catch { return false; }
  const name = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return false;
  if (!name || NAMED_ENVIRONMENTS.includes(name)) return false;
  const localDisposable = LOCAL_HOSTS.includes(parsed.hostname) && /test|contract|fixture/i.test(name);
  const ciService = env.CI === 'true' && parsed.hostname === 'postgres' && name === 'relayhall_ci';
  return localDisposable || ciService;
}

/** True when a live database was asked for: the full tier flag, or an explicit URL. */
export function liveDatabaseRequested(env: LiveEnv = process.env): boolean {
  return env.RELAYHALL_LIVE_REQUIRED === 'true' || Boolean(env.RELAYHALL_TEST_DB_URL);
}

/**
 * Throws when a live database was asked for and `rawUrl` cannot be used.
 * Returns whether the live half may run; false only for a plain unasked run.
 */
export function requireLiveDatabase(suite: string, rawUrl: string | undefined, env: LiveEnv = process.env): boolean {
  if (liveDatabaseAccepted(rawUrl, env)) return true;
  if (!liveDatabaseRequested(env)) return false;
  const name = liveDatabaseName(rawUrl);
  throw new Error(
    `${suite} needs a disposable database and ${name ? `refuses the target named "${name}"` : 'was given none'}: `
      + 'a live suite fails, it never skips, once the full tier or RELAYHALL_TEST_DB_URL asks for it.',
  );
}
