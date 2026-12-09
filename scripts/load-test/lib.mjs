// Shared helpers for the RelayHall load test: HTTP client with a tiny cookie
// jar, latency recorder, percentile maths and credential-file loading.
// Node 20+, standard library only. Secrets are never logged: request bodies
// and headers are not recorded, only method, route template, status and time.
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

export const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    if (timer?.unref) timer.unref();
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }
  });

/** Uniform jitter in [ms*(1-f), ms*(1+f)]. */
export function jitter(ms, fraction = 0.1) {
  return Math.max(0, Math.round(ms * (1 - fraction + Math.random() * 2 * fraction)));
}

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/** Weighted pick from [{ weight, ...}] entries. */
export function pickWeighted(entries) {
  const total = entries.reduce((sum, e) => sum + (e.weight ?? 1), 0);
  let r = Math.random() * total;
  for (const e of entries) {
    r -= e.weight ?? 1;
    if (r <= 0) return e;
  }
  return entries[entries.length - 1];
}

export async function readJsonFile(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

// ── Metrics ────────────────────────────────────────────────────────────────

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Records samples per key. A sample is { ms, status } where status is an HTTP
 * status number or a string ('timeout', 'neterr'). Raw latencies are kept so
 * that shards can be merged with exact percentiles.
 */
export class Recorder {
  constructor() {
    this.series = new Map(); // key -> { lat: number[], statuses: Map }
    this.windows = []; // rolling samples for the abort guard: [t, ok]
  }

  add(kind, key, ms, status, stage) {
    const k = `${kind}\u0000${key}`;
    let s = this.series.get(k);
    if (!s) {
      s = { kind, key, lat: [], okLat: [], statuses: {}, stages: {} };
      this.series.set(k, s);
    }
    const rounded = Math.round(ms * 10) / 10;
    s.lat.push(rounded);
    if (typeof status === 'number' && status < 400) s.okLat.push(rounded);
    s.statuses[status] = (s.statuses[status] ?? 0) + 1;
    if (stage !== undefined) s.stages[stage] = (s.stages[stage] ?? 0) + 1;
    if (kind === 'endpoint') {
      const now = Date.now();
      this.windows.push([now, classify(status)]);
      if (this.windows.length > 200000) this.windows.splice(0, 100000);
    }
  }

  /** Error share over the last windowMs (endpoint samples only). */
  windowRates(windowMs = 60000) {
    const since = Date.now() - windowMs;
    let total = 0;
    let errors = 0;
    let limited = 0;
    for (let i = this.windows.length - 1; i >= 0; i -= 1) {
      const [t, c] = this.windows[i];
      if (t < since) break;
      total += 1;
      if (c === 'error') errors += 1;
      if (c === 'limited') limited += 1;
    }
    return { total, errors, limited, errorRate: total ? errors / total : 0, limitedRate: total ? limited / total : 0 };
  }

  toJSON() {
    return [...this.series.values()];
  }
}

/** 'ok' | 'limited' (429) | 'error' (other >=400, timeout, network). */
export function classify(status) {
  if (status === 429) return 'limited';
  if (typeof status === 'number' && status < 400) return 'ok';
  return 'error';
}

export function summarizeSeries(s) {
  const sorted = [...s.lat].sort((a, b) => a - b);
  const okSorted = [...s.okLat].sort((a, b) => a - b);
  const count = sorted.length;
  let limited = 0;
  let errors = 0;
  const errorsByStatus = {};
  for (const [status, n] of Object.entries(s.statuses)) {
    const st = Number.isNaN(Number(status)) ? status : Number(status);
    const c = classify(st);
    if (c === 'limited') limited += n;
    if (c === 'error') {
      errors += n;
      errorsByStatus[status] = n;
    }
  }
  return {
    kind: s.kind,
    key: s.key,
    count,
    ok: count - limited - errors,
    limited429: limited,
    errors,
    errorsByStatus,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: count ? sorted[count - 1] : null,
    okP50: percentile(okSorted, 50),
    okP95: percentile(okSorted, 95),
    okP99: percentile(okSorted, 99),
    okMax: okSorted.length ? okSorted[okSorted.length - 1] : null,
  };
}

/** Merge raw series from several shard result files. */
export function mergeSeries(seriesLists) {
  const merged = new Map();
  for (const list of seriesLists) {
    for (const s of list) {
      const k = `${s.kind}\u0000${s.key}`;
      let m = merged.get(k);
      if (!m) {
        m = { kind: s.kind, key: s.key, lat: [], okLat: [], statuses: {}, stages: {} };
        merged.set(k, m);
      }
      m.lat.push(...s.lat);
      m.okLat.push(...(s.okLat ?? []));
      for (const [st, n] of Object.entries(s.statuses)) m.statuses[st] = (m.statuses[st] ?? 0) + n;
      for (const [st, n] of Object.entries(s.stages ?? {})) m.stages[st] = (m.stages[st] ?? 0) + n;
    }
  }
  return [...merged.values()];
}

// ── HTTP client ────────────────────────────────────────────────────────────

/**
 * One simulated client (a browser profile or an agent process). Holds its own
 * cookies and optional bearer credential. Every call is timed until the body
 * has been fully read, as a browser would.
 */
export class Client {
  constructor({ base, recorder, timeoutMs = 30000, bearer = null, userAgent = 'relayhall-load-test/1', stageRef = { stage: 0 } }) {
    this.base = base.replace(/\/+$/, '');
    this.recorder = recorder;
    this.timeoutMs = timeoutMs;
    this.bearer = bearer;
    this.cookies = new Map();
    this.userAgent = userAgent;
    this.stageRef = stageRef;
    this.stopped = false;
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  absorbCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const line of list) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (/max-age=0/i.test(line) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  /**
   * @param {string} method
   * @param {string} path  absolute path starting with '/'
   * @param {object} opts  { label, body, headers, record=true, parse='json'|'text'|'none' }
   * @returns {Promise<{status:number|string, ms:number, data:any, headers?:Headers}>}
   */
  async request(method, path, opts = {}) {
    const label = opts.label ?? `${method} ${path.split('?')[0]}`;
    const headers = { 'User-Agent': this.userAgent, Accept: opts.accept ?? 'application/json', ...(opts.headers ?? {}) };
    if (this.bearer) headers.Authorization = `Bearer ${this.bearer}`;
    const cookie = this.cookieHeader();
    if (cookie) headers.Cookie = cookie;
    let body;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const started = performance.now();
    let status;
    let data = null;
    let resHeaders;
    try {
      const res = await fetch(this.base + path, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
      resHeaders = res.headers;
      this.absorbCookies(res);
      const text = await res.text();
      if (opts.parse !== 'none' && text) {
        if (opts.parse === 'text') data = text;
        else {
          try { data = JSON.parse(text); } catch { data = null; }
        }
      }
    } catch (err) {
      status = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'neterr';
    }
    const ms = performance.now() - started;
    if (opts.record !== false) this.recorder.add('endpoint', label, ms, status, this.stageRef.stage);
    return { status, ms, data, headers: resHeaders };
  }
}

/** Run fn every ~intervalMs (jittered) until stop() or client.stopped. */
export function every(client, intervalMs, fn, { initialDelayMs } = {}) {
  let timer = null;
  let stopped = false;
  const tick = async () => {
    if (stopped || client.stopped) return;
    try { await fn(); } catch { /* recorded by the client */ }
    if (!stopped && !client.stopped) {
      timer = setTimeout(tick, jitter(intervalMs, 0.05));
      if (timer?.unref) timer.unref();
    }
  };
  timer = setTimeout(tick, initialDelayMs ?? Math.floor(Math.random() * intervalMs));
  if (timer?.unref) timer.unref();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
