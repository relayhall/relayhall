/*
 * HEADER ASSERTION - the isolated diagram frame (knowledge views design v5
 * section 6.1, card d1063d31).
 *
 * The knowledge reader draws Mermaid inside `<iframe sandbox="allow-scripts">`
 * loading /dashboard/diagram-frame.html. Pinned against the real file,
 * comments stripped:
 *
 *  (a) `$relayhall_csp_diagram_frame` is EXACTLY the design's policy:
 *      default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';
 *      img-src data:; frame-ancestors 'self';
 *  (b) the exact location `= /dashboard/diagram-frame.html` sends that policy,
 *      `X-Frame-Options "SAMEORIGIN"`, nosniff and a revalidated cache, serves
 *      the file itself (an alias, no try_files fallback into the dashboard
 *      location) and sends no other CSP;
 *  (c) the dashboard's own policy and the hand-off policy are unchanged from
 *      main (their exact strings, theme boot hash included), and no other
 *      location sends the frame policy.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '../nginx.conf'), 'utf-8')
  .split('\n')
  .map((line) => line.replace(/#.*$/, ''))
  .join('\n');

const FRAME_POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; frame-ancestors 'self'";
const DASHBOARD_POLICY = "default-src 'self'; script-src 'self' 'sha256-p62EDMEN+tmK7OL9Aevygjmux5c2p3gl5X5SGltb4Jw='; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'";
const HANDOFF_POLICY = DASHBOARD_POLICY.replace("frame-ancestors 'self'", "frame-ancestors 'none'");
const FRAME_LOCATION = '= /dashboard/diagram-frame.html';

interface Location { match: string; own: string }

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
    out.push({ match: m[1].trim(), own: source.slice(start, index).replace(/location\s+[^{]*\{[^{}]*\}/g, '') });
    m = re.exec(source);
  }
  return out;
}

const setValues = (source: string, name: string) =>
  [...source.matchAll(new RegExp(`set\\s+\\$${name}\\s+"([^"]+)";`, 'g'))].map((v) => v[1]);

function frameProblems(source: string): string[] {
  const problems: string[] = [];
  const frame = setValues(source, 'relayhall_csp_diagram_frame');
  if (frame.length !== 1 || frame[0] !== FRAME_POLICY) problems.push('frame policy');
  if (JSON.stringify(setValues(source, 'relayhall_csp')) !== JSON.stringify([DASHBOARD_POLICY])) problems.push('dashboard policy changed');
  if (JSON.stringify(setValues(source, 'relayhall_csp_handoff')) !== JSON.stringify([HANDOFF_POLICY])) problems.push('hand-off policy changed');
  const all = locations(source);
  const page = all.filter((loc) => loc.match === FRAME_LOCATION);
  if (page.length !== 1) { problems.push('frame location'); return problems; }
  const own = page[0].own;
  const csps = [...own.matchAll(/add_header\s+Content-Security-Policy\s+(\S+)\s+always;/g)].map((v) => v[1]);
  if (JSON.stringify(csps) !== JSON.stringify(['$relayhall_csp_diagram_frame'])) problems.push('frame location policy');
  const frames = [...own.matchAll(/add_header\s+X-Frame-Options\s+"([^"]*)"\s+always;/g)].map((v) => v[1]);
  if (JSON.stringify(frames) !== JSON.stringify(['SAMEORIGIN'])) problems.push('frame SAMEORIGIN');
  if (!/add_header\s+X-Content-Type-Options\s+"nosniff"\s+always;/.test(own)) problems.push('frame nosniff');
  if (!/add_header\s+Cache-Control\s+"no-cache, must-revalidate"\s+always;/.test(own)) problems.push('frame cache');
  if (!/alias\s+\/usr\/share\/nginx\/html\/diagram-frame\.html;/.test(own) || /try_files/.test(own)) problems.push('frame serves itself');
  for (const loc of all) {
    if (loc.match !== FRAME_LOCATION && /\$relayhall_csp_diagram_frame/.test(loc.own)) problems.push(`frame policy at ${loc.match}`);
  }
  return problems;
}

describe('nginx headers of the isolated diagram frame (design v5 section 6.1)', () => {
  it('the real config has no problem', () => {
    expect(frameProblems(SOURCE)).toEqual([]);
  });

  it('the frame policy forbids every fetch but its own scripts and data images', () => {
    const [policy] = setValues(SOURCE, 'relayhall_csp_diagram_frame');
    expect(policy).toBe(FRAME_POLICY);
    expect(policy).not.toMatch(/connect-src|unsafe-eval|frame-src|\*/);
  });

  const mutants: Array<[string, (s: string) => string, string]> = [
    ['frame policy widened with connect-src', (s) => s.replace("img-src data:; frame-ancestors 'self'\"", "img-src data:; connect-src *; frame-ancestors 'self'\""), 'frame policy'],
    ['frame location sends the dashboard policy', (s) => s.replace('$relayhall_csp_diagram_frame always', '$relayhall_csp always'), 'frame location policy'],
    ['frame SAMEORIGIN dropped', (s) => s.replace(/(location = \/dashboard\/diagram-frame\.html \{[^}]*?)add_header X-Frame-Options "SAMEORIGIN" always;/, '$1'), 'frame SAMEORIGIN'],
    ['frame falls back into /dashboard/', (s) => s.replace('alias /usr/share/nginx/html/diagram-frame.html;', 'alias /usr/share/nginx/html/;\n        try_files $uri /dashboard/index.html;'), 'frame serves itself'],
    ['frame location removed', (s) => s.replace('location = /dashboard/diagram-frame.html', 'location = /dashboard/diagram-frame-gone.html'), 'frame location'],
    ['dashboard policy widened for the frame', (s) => s.replace("img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'\"", "img-src 'self' data: https:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'\""), 'dashboard policy changed'],
  ];
  it.each(mutants)('a mutant is caught: %s', (_name, mutate, expected) => {
    const mutated = mutate(SOURCE);
    expect(mutated).not.toBe(SOURCE);
    const found = frameProblems(mutated);
    expect(found.some((problem) => problem.startsWith(expected)), found.join('; ')).toBe(true);
  });
});
