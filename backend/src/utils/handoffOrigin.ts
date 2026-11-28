/**
 * The origin a CLI hand-off page may approve or deny from (CLI step-up design
 * §9.1, slice CS-0).
 *
 * The hand-off routes that a person's browser posts to (approve, deny) are
 * cookie-authenticated, so a page on any other origin that can make the browser
 * send the cookie could drive them. They therefore compare the request's
 * `Origin` header against ONE origin taken from configuration, never from the
 * request: not `Host`, not `X-Forwarded-Host`, not the `Origin` itself.
 *
 *   1. `RELAYHALL_PUBLIC_APP_URL`, when it is set: its origin (the same
 *      variable `routes/sso.ts` builds its redirect targets from). When it is
 *      set but is not an http(s) URL the answer is "no usable configuration";
 *      it never falls through to the next rule, so a typo cannot quietly
 *      switch the anchor to a different variable.
 *   2. Otherwise `CORS_ORIGIN`, but only when it names exactly one origin (no
 *      `*`, no list, no path).
 *   3. Otherwise there is no usable configuration and the routes fail CLOSED:
 *      503 `HANDOFF_ORIGIN_UNCONFIGURED`. One boot-log line names the variable
 *      (`logHandoffOriginOnce`).
 *
 * A request whose `Origin` is missing or differs is 403
 * `HANDOFF_ORIGIN_MISMATCH`; a body that is not `application/json` is 415
 * `HANDOFF_JSON_REQUIRED` (the global urlencoded parser stays on, so the
 * routes refuse form posts themselves).
 *
 * The hand-off `url` handed to a program is built from the same configured
 * origin (`handoffOriginUrl`), never from the request.
 */
import type { NextFunction, Request, Response } from 'express';

export type HandoffOriginSource = 'RELAYHALL_PUBLIC_APP_URL' | 'CORS_ORIGIN';

export interface HandoffOrigin {
  origin: string;
  source: HandoffOriginSource;
}

export type HandoffOriginEnv = Record<string, string | undefined>;

export type HandoffOriginRefusalCode =
  | 'HANDOFF_ORIGIN_UNCONFIGURED'
  | 'HANDOFF_ORIGIN_MISMATCH'
  | 'HANDOFF_JSON_REQUIRED';

export type HandoffOriginCheck =
  | { ok: true; origin: string }
  | { ok: false; status: 403 | 415 | 503; code: HandoffOriginRefusalCode; message: string };

/**
 * One concrete host, as the URL parser serializes it: DNS labels (letters,
 * digits, inner hyphens; IDNs arrive already punycoded), or an IPv4 or
 * bracketed IPv6 literal. The WHATWG parser lets `*` and `,` through in a
 * host (`https://*.example.test`, `https://a,b.example.test` both parse), so a
 * wildcard or a list would otherwise pass as "one exact origin".
 */
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const CONCRETE_HOST = new RegExp(`^(?:${LABEL}(?:\\.${LABEL})*|\\[[0-9a-f:.]+\\])$`);

/** The serialized origin of an absolute http(s) URL with no userinfo and one concrete host, or null. */
function httpOrigin(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!CONCRETE_HOST.test(parsed.hostname)) return null;
  return parsed.origin;
}

/**
 * The configured origin, or null when there is no usable configuration.
 * Re-read on every call, so a restart with a new environment is honoured;
 * nothing is cached.
 */
export function configuredHandoffOrigin(env: HandoffOriginEnv = process.env): HandoffOrigin | null {
  const appUrl = (env.RELAYHALL_PUBLIC_APP_URL ?? '').trim();
  if (appUrl) {
    const origin = httpOrigin(appUrl);
    return origin ? { origin, source: 'RELAYHALL_PUBLIC_APP_URL' } : null;
  }
  const cors = (env.CORS_ORIGIN ?? '').trim();
  if (!cors) return null;
  const origin = httpOrigin(cors);
  // "Exactly one origin": the value must BE one serialized origin of one
  // concrete host. `httpOrigin` refuses a wildcard or comma host; this
  // comparison refuses a path and anything else that does not round-trip
  // through the URL parser unchanged.
  if (!origin || origin !== cors.replace(/\/$/, '')) return null;
  return { origin, source: 'CORS_ORIGIN' };
}

const JSON_CONTENT_TYPE = /^application\/json\s*(?:;|$)/i;

/**
 * Decide one approve/deny request. Order: configuration (fail closed before
 * anything else is read), then the Origin header, then the body type.
 */
export function checkHandoffRequestOrigin(
  req: { headers: Record<string, string | string[] | undefined> },
  env: HandoffOriginEnv = process.env,
): HandoffOriginCheck {
  const configured = configuredHandoffOrigin(env);
  if (!configured) {
    return {
      ok: false,
      status: 503,
      code: 'HANDOFF_ORIGIN_UNCONFIGURED',
      message: 'CLI hand-off approval is unavailable until RELAYHALL_PUBLIC_APP_URL (or one exact CORS_ORIGIN) is configured',
    };
  }
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin !== configured.origin) {
    return {
      ok: false,
      status: 403,
      code: 'HANDOFF_ORIGIN_MISMATCH',
      message: 'This request did not come from the RelayHall dashboard origin',
    };
  }
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string' || !JSON_CONTENT_TYPE.test(contentType)) {
    return {
      ok: false,
      status: 415,
      code: 'HANDOFF_JSON_REQUIRED',
      message: 'CLI hand-off requests must be sent as application/json',
    };
  }
  return { ok: true, origin: configured.origin };
}

/** Express guard for the approve and deny routes (mounted by slice CS-2). */
export function requireHandoffOrigin(req: Request, res: Response, next: NextFunction): void {
  const check = checkHandoffRequestOrigin(req);
  if (check.ok) {
    next();
    return;
  }
  res.status(check.status).json({ error: 'Hand-off refused', code: check.code, message: check.message });
}

/**
 * An absolute URL on the configured origin for `pathname` (which must start
 * with exactly one `/`), or null when there is no usable configuration.
 */
export function handoffOriginUrl(pathname: string, env: HandoffOriginEnv = process.env): string | null {
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return null;
  const configured = configuredHandoffOrigin(env);
  return configured ? `${configured.origin}${pathname}` : null;
}

/** The one boot-log line, without logging it. */
export function handoffOriginBootLine(env: HandoffOriginEnv = process.env): { level: 'info' | 'warn'; line: string } {
  const configured = configuredHandoffOrigin(env);
  if (configured) {
    return {
      level: 'info',
      line: `[CliHandoff] approve/deny accept only Origin ${configured.origin} (from ${configured.source})`,
    };
  }
  if ((env.RELAYHALL_PUBLIC_APP_URL ?? '').trim()) {
    return {
      level: 'warn',
      line: '[CliHandoff] RELAYHALL_PUBLIC_APP_URL is not an http(s) URL; hand-off approve/deny refuse with HANDOFF_ORIGIN_UNCONFIGURED until it is corrected',
    };
  }
  return {
    level: 'warn',
    line: '[CliHandoff] RELAYHALL_PUBLIC_APP_URL is not set and CORS_ORIGIN is not one exact origin; hand-off approve/deny refuse with HANDOFF_ORIGIN_UNCONFIGURED until RELAYHALL_PUBLIC_APP_URL is set',
  };
}

let bootLineLogged = false;

/** Log the boot line once per process; later calls log nothing and answer false. */
export function logHandoffOriginOnce(
  sink: { log: (line: string) => void; warn: (line: string) => void } = console,
  env: HandoffOriginEnv = process.env,
): boolean {
  if (bootLineLogged) return false;
  bootLineLogged = true;
  const { level, line } = handoffOriginBootLine(env);
  if (level === 'warn') sink.warn(line);
  else sink.log(line);
  return true;
}

/** Test seam. */
export function __resetHandoffOriginBootLineForTests(): void {
  bootLineLogged = false;
}
