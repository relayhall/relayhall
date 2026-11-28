/*
 * HEADER ASSERTION - who may frame the dashboard (CLI step-up design section
 * 9.2, C13; slice CS-3).
 *
 * The dashboard is served by this nginx, not by the backend (whose `helmet()`
 * covers API responses only), so anti-framing lives here. Pinned against the
 * real file, comments stripped:
 *
 *  (a) `$relayhall_csp` carries `frame-ancestors 'self'`;
 *  (b) EVERY location that sends `$relayhall_csp` also sends
 *      `X-Frame-Options "SAMEORIGIN"`, the nested asset location included
 *      (a child `add_header` discards every header its parent set);
 *  (c) `$relayhall_csp_handoff` is `$relayhall_csp` with `frame-ancestors
 *      'none'` and nothing else changed, so it keeps the theme boot hash;
 *  (d) the exact `location ^~ /dashboard/cli-handoff/` sends that policy,
 *      `X-Frame-Options "DENY"`, `Cache-Control "no-store"` and nosniff, and
 *      nothing weaker;
 *  (e) that location serves the shell ITSELF: its `try_files` names no URI
 *      under /dashboard, because a fallback URI is an internal redirect into
 *      `location /dashboard/` and the page would leave with that location's
 *      SAMEORIGIN headers instead of DENY (measured on a real nginx);
 *  (f) no location sends a CSP without a framing header, and none sends
 *      `X-Frame-Options` with any other value.
 */
import { describe, expect, it } from 'vitest';
import { matchPath } from 'react-router-dom';
import { APPROVALS_BATCH_REVIEW_ROUTE } from './utils/approvalBatch';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '../nginx.conf'), 'utf-8')
  .split('\n')
  .map((line) => line.replace(/#.*$/, ''))
  .join('\n');

interface Location { match: string; own: string }

/** Every location with its OWN directives (nested locations cut out of the parent). */
function locations(source: string): Location[] {
  const out: Location[] = [];
  const re = /location\s+([^{;]+?)\s*\{/g;
  let m = re.exec(source);
  while (m !== null) {
    let depth = 0;
    let index = m.index + m[0].length - 1;
    const start = index + 1;
    for (; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1;
      else if (source[index] === '}') { depth -= 1; if (depth === 0) break; }
    }
    const body = source.slice(start, index);
    out.push({ match: m[1].trim(), own: body.replace(/location\s+[^{]*\{[^{}]*\}/g, '') });
    m = re.exec(source);
  }
  return out;
}

function policy(name: string, source: string = SOURCE): string {
  const found = [...source.matchAll(new RegExp(`set\\s+\\$${name}\\s+"([^"]+)";`, 'g'))];
  expect(found, `exactly one ${name}`).toHaveLength(1);
  return found[0][1];
}

const HANDOFF = '/dashboard/cli-handoff/';
const BATCH_REVIEW = '/dashboard/approvals-batch-review/';

/**
 * The location nginx picks for a request path, merge_slashes on (the
 * default): an exact `=` match first, else the longest literal prefix. Regex
 * locations are not consulted: every review-page spelling must land on an
 * exact or `^~` location, which a regex never overrides.
 */
function servingLocation(all: Location[], raw: string): Location | undefined {
  const path = raw.replace(/\/{2,}/g, '/');
  const exact = all.find((loc) => loc.match === `= ${path}`);
  if (exact) return exact;
  return all
    .filter((loc) => !loc.match.startsWith('=') && !loc.match.startsWith('~'))
    .map((loc) => ({ loc, prefix: loc.match.replace(/^\^~\s+/, '') }))
    .filter(({ prefix }) => path.startsWith(prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0]?.loc;
}

/** The spellings react-router renders the review page at, from the App's own route spec. */
function batchReviewSpellings(): string[] {
  const candidates = ['/approvals-batch-review/', '/approvals-batch-review', '/approvals-batch-review//',
    '//approvals-batch-review/', '/approvals-batch-review///', '/Approvals-Batch-Review/', '/approvals-batch-review/x'];
  return candidates.filter((path) => matchPath({ ...APPROVALS_BATCH_REVIEW_ROUTE, end: true }, path) !== null);
}
const sendsDashboardPolicy = (loc: Location) => /add_header\s+Content-Security-Policy\s+\$relayhall_csp\s+always;/.test(loc.own);
const frameValues = (loc: Location) => [...loc.own.matchAll(/add_header\s+X-Frame-Options\s+"([^"]*)"\s+always;/g)].map((v) => v[1]);

function framingProblems(source: string): string[] {
  const problems: string[] = [];
  const all = locations(source);
  const main = [...source.matchAll(/set\s+\$relayhall_csp\s+"([^"]+)";/g)].map((v) => v[1]);
  const handoff = [...source.matchAll(/set\s+\$relayhall_csp_handoff\s+"([^"]+)";/g)].map((v) => v[1]);
  if (main.length !== 1) problems.push('one $relayhall_csp');
  else if (!main[0].includes("frame-ancestors 'self'")) problems.push("frame-ancestors 'self'");
  if (handoff.length !== 1) problems.push('one $relayhall_csp_handoff');
  else if (main.length === 1 && handoff[0] !== main[0].replace("frame-ancestors 'self'", "frame-ancestors 'none'")) {
    problems.push('hand-off policy drift');
  }
  for (const loc of all) {
    const csp = /add_header\s+Content-Security-Policy\s/.test(loc.own);
    const frames = frameValues(loc);
    if (sendsDashboardPolicy(loc) && (frames.length !== 1 || frames[0] !== 'SAMEORIGIN')) problems.push(`SAMEORIGIN at ${loc.match}`);
    if (csp && frames.length === 0) problems.push(`no framing header at ${loc.match}`);
    if (frames.some((value) => value !== 'SAMEORIGIN' && value !== 'DENY')) problems.push(`odd X-Frame-Options at ${loc.match}`);
  }
  const checkDenialPage = (prefix: string, label: string, requireNoReferrer = false) => {
    const page = all.filter((loc) => loc.match === `^~ ${prefix}`);
    if (page.length !== 1) {
      problems.push(`${label} location`);
      return;
    }
    const own = page[0].own;
    if (!/add_header\s+Content-Security-Policy\s+\$relayhall_csp_handoff\s+always;/.test(own)) problems.push(`${label} policy`);
    if (sendsDashboardPolicy(page[0])) problems.push(`${label} sends the dashboard policy`);
    if (JSON.stringify(frameValues(page[0])) !== JSON.stringify(['DENY'])) problems.push(`${label} DENY`);
    if (!/add_header\s+Cache-Control\s+"no-store"\s+always;/.test(own)) problems.push(`${label} no-store`);
    if (!/add_header\s+X-Content-Type-Options\s+"nosniff"\s+always;/.test(own)) problems.push(`${label} nosniff`);
    if (requireNoReferrer && !/add_header\s+Referrer-Policy\s+"no-referrer"\s+always;/.test(own)) {
      problems.push(`${label} referrer-policy`);
    }
    const tries = [...own.matchAll(/try_files\s+([^;]+);/g)].map((v) => v[1].trim().split(/\s+/));
    if (tries.length !== 1 || tries[0].some((arg) => arg.startsWith('/dashboard'))) problems.push(`${label} internal redirect`);
  };
  checkDenialPage(HANDOFF, 'hand-off');
  checkDenialPage('/dashboard/gateway-verify/', 'gateway-verify', true);
  checkDenialPage('/dashboard/approvals-batch-review/', 'batch-review');
  // Round-1 B1: every spelling the router renders the review page at is served
  // by the DENY location, or redirected to it with its query kept.
  for (const spelling of batchReviewSpellings()) {
    const served = servingLocation(all, `/dashboard${spelling}`);
    const deny = served?.match === `^~ ${BATCH_REVIEW}`;
    const redirect = Boolean(served && new RegExp(`return\\s+30[178]\\s+${BATCH_REVIEW}\\$is_args\\$args;`).test(served.own));
    if (!deny && !redirect) problems.push(`batch-review spelling ${spelling} served by ${served?.match ?? 'nothing'}`);
  }
  return problems;
}

describe('nginx anti-framing headers (CLI step-up design section 9.2)', () => {
  it('the real config has no framing problem', () => {
    expect(framingProblems(SOURCE)).toEqual([]);
  });

  it("the dashboard policy carries frame-ancestors 'self' and the hand-off policy differs in that one directive", () => {
    const main = policy('relayhall_csp');
    const handoff = policy('relayhall_csp_handoff');
    expect(main).toContain("frame-ancestors 'self'");
    expect(handoff).toContain("frame-ancestors 'none'");
    expect(handoff).toBe(main.replace("frame-ancestors 'self'", "frame-ancestors 'none'"));
    // The theme boot hash is the same token in both (check-theme-boot-hash.py finds it).
    const hash = main.match(/'sha256-[A-Za-z0-9+/=]+'/)?.[0];
    expect(hash).toBeTruthy();
    expect(handoff).toContain(hash!);
  });

  it('every location that sends the dashboard policy sends SAMEORIGIN, the nested asset location included', () => {
    const sending = locations(SOURCE).filter(sendsDashboardPolicy);
    // = /, = /about, = /settings, /settings/, /dashboard/, its nested asset location, = /dashboard.
    expect(sending.map((loc) => loc.match)).toEqual(expect.arrayContaining(['= /', '= /about', '= /settings', '/settings/', '/dashboard/', '= /dashboard']));
    expect(sending.some((loc) => loc.match.startsWith('~*'))).toBe(true);
    for (const loc of sending) expect(frameValues(loc), loc.match).toEqual(['SAMEORIGIN']);
  });

  it('the hand-off page location sends the stricter policy, DENY, no-store and nosniff, and serves the shell itself', () => {
    const page = locations(SOURCE).find((loc) => loc.match === `^~ ${HANDOFF}`);
    expect(page).toBeTruthy();
    expect(page!.own).toMatch(/add_header Content-Security-Policy \$relayhall_csp_handoff always;/);
    expect(frameValues(page!)).toEqual(['DENY']);
    expect(page!.own).toMatch(/add_header Cache-Control "no-store" always;/);
    expect(page!.own).toMatch(/add_header X-Content-Type-Options "nosniff" always;/);
    expect(page!.own).toMatch(/try_files \/index\.html =404;/);
  });

  // Each mutant changes ONE thing in the real config and must be caught by name.
  const mutants: Array<[string, (s: string) => string, string]> = [
    ['frame-ancestors self dropped', (s) => s.replace("; frame-ancestors 'self'\"", '"'), "frame-ancestors 'self'"],
    ['hand-off policy equal to the dashboard one', (s) => s.replace(/(set \$relayhall_csp_handoff "[^"]*)frame-ancestors 'none'/, "$1frame-ancestors 'self'"), 'hand-off policy drift'],
    ['nested asset SAMEORIGIN dropped', (s) => s.replace(/(location ~\*[^{]*\{[^}]*?)add_header X-Frame-Options "SAMEORIGIN" always;/, '$1'), 'SAMEORIGIN at ~*'],
    ['/dashboard/ SAMEORIGIN dropped', (s) => s.replace(/(location \/dashboard\/ \{[^~]*?)add_header X-Frame-Options "SAMEORIGIN" always;/, '$1'), 'SAMEORIGIN at /dashboard/'],
    ['hand-off DENY weakened', (s) => s.replace('X-Frame-Options "DENY"', 'X-Frame-Options "SAMEORIGIN"'), 'hand-off DENY'],
    ['hand-off on the dashboard policy', (s) => s.replace('$relayhall_csp_handoff always', '$relayhall_csp always'), 'hand-off policy'],
    ['hand-off cached', (s) => s.replace(/(location \^~ \/dashboard\/cli-handoff\/ \{[^}]*?)"no-store"/, '$1"no-cache"'), 'hand-off no-store'],
    ['hand-off falls back into /dashboard/', (s) => s.replace('try_files /index.html =404;', 'try_files $uri $uri/ /dashboard/index.html;'), 'hand-off internal redirect'],
    ['hand-off location removed', (s) => s.replace('location ^~ /dashboard/cli-handoff/', 'location = /dashboard/cli-handoff-gone'), 'hand-off location'],
    ['gateway-verify location removed', (s) => s.replace('location ^~ /dashboard/gateway-verify/', 'location = /dashboard/gateway-verify-gone'), 'gateway-verify location'],
    ['batch-review location removed', (s) => s.replace('location ^~ /dashboard/approvals-batch-review/', 'location = /dashboard/approvals-batch-review-gone'), 'batch-review location'],
    ['batch-review framed by the dashboard', (s) => s.replace(/(location \^~ \/dashboard\/approvals-batch-review\/ \{[^}]*?)"DENY"/, '$1"SAMEORIGIN"'), 'batch-review DENY'],
    ['batch-review slashless spelling not redirected', (s) => s.replace('location = /dashboard/approvals-batch-review {', 'location = /dashboard/approvals-batch-review-gone {'), 'batch-review spelling /approvals-batch-review served by /dashboard/'],
    ['batch-review redirect drops the query', (s) => s.replace('return 308 /dashboard/approvals-batch-review/$is_args$args;', 'return 308 /dashboard/approvals-batch-review/;'), 'batch-review spelling /approvals-batch-review served by = /dashboard/approvals-batch-review'],
    ['gateway-verify no-referrer dropped', (s) => s.replace('add_header Referrer-Policy "no-referrer" always;', ''), 'gateway-verify referrer-policy'],
  ];
  it.each(mutants)('a mutant is caught: %s', (_name, mutate, expected) => {
    const mutated = mutate(SOURCE);
    expect(mutated).not.toBe(SOURCE);
    const found = framingProblems(mutated);
    expect(found.some((problem) => problem.startsWith(expected)), found.join('; ')).toBe(true);
  });
});
