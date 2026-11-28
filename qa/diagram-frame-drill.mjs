#!/usr/bin/env node
/**
 * diagram-frame-drill.mjs: the real-browser proof of the isolated diagram frame
 * (knowledge views design v5 section 6.1, card d1063d31).
 *
 * WHY A BROWSER. Mermaid lays out by measuring live DOM, and the frame runs in
 * `<iframe sandbox="allow-scripts">` with an OPAQUE origin under its own CSP.
 * Whether that frame can load its script, whether 'self' still admits it from an
 * opaque origin, and whether Mermaid draws there are browser facts jsdom cannot
 * show. The unit suites pin the configuration, the message checks and the
 * output pass (src/components/knowledge/markdown/diagramFrame.test.ts); this
 * drill pins what Chromium and Firefox do with them.
 *
 * WHAT IT DOES. It serves the BUILT dashboard and a fake API entirely through
 * Playwright request interception (no server, no network, no database). Every
 * document gets the headers nginx.conf gives it, read from the real file: the
 * dashboard policy for the dashboard, `$relayhall_csp_diagram_frame` for
 * /dashboard/diagram-frame.html. In each browser it checks:
 *   spike      the frame loads its script and answers "ready"; the dashboard
 *              cannot reach into it (opaque origin); it draws a flowchart;
 *   init       `%%{init}%%` directives that try to change securityLevel
 *              ("loose", "sandbox"), htmlLabels and maxTextSize change nothing;
 *   advisory   the payloads of Mermaid's published advisories (GHSA ids below)
 *              raise no dialog, answer in bounded time, and no SVG the frame
 *              returns carries script;
 *   reader     the knowledge reader shows a note's diagram as an <img> with a
 *              data: SVG source that decodes, carries no script, no
 *              foreignObject and no javascript:, and logs no CSP violation;
 *   fallback   with the frame page missing, the diagram stays code with its note.
 *
 * Usage (needs the `playwright` package with Chromium and Firefox, installed by
 * the caller, for example inside the matching Playwright container image):
 *   node qa/diagram-frame-drill.mjs <frontend/dist> <frontend/nginx.conf> <output dir>
 * Exit status 0 = every check passed in every browser, 1 = a check failed.
 */
import { chromium, firefox } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [dist, nginxConf, outDir] = process.argv.slice(2);
if (!dist || !nginxConf || !outDir) { console.error('usage: diagram-frame-drill.mjs <dist> <nginx.conf> <outDir>'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const ORIGIN = 'http://127.0.0.1:4813';
const BASE = '/dashboard/';
const conf = fs.readFileSync(nginxConf, 'utf8').split('\n').map((l) => l.replace(/#.*$/, '')).join('\n');
const policy = (name) => { const m = new RegExp(`set\\s+\\$${name}\\s+"([^"]+)";`).exec(conf); if (!m) throw new Error(`no ${name}`); return m[1]; };
const DASHBOARD_CSP = policy('relayhall_csp');
const FRAME_CSP = policy('relayhall_csp_diagram_frame');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };

const NOTE = [
  '# Release runbook', '', 'A short note with one diagram.', '',
  '```mermaid', 'flowchart LR', '  build[Build] --> test{Tests green?}', '  test -- yes --> ship[Ship]', '  test -- no --> fix[Fix] --> build', '```', '',
  'After the diagram.',
].join('\n');

const ME = { id: '00000000-0000-4000-8000-0000000000b0', handle: 'drill-owner', displayName: 'Drill Owner', kind: 'account', role: 'admin', status: 'active' };
const SOURCE = { id: '00000000-0000-4000-8000-00000000a001', name: 'Team notes', claimsMode: 'none', protocol_version: 2, categories: ['relaybrain:note'] };
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
function api(p, note) {
  const ok = (b) => ({ status: 200, body: { success: true, ...b } });
  if (p === '/api/config') return { status: 200, body: { displayName: 'RelayHall', loginTitle: 'W', loginSubtitle: 'H', defaultTheme: 'relay-dark', accentColor: null, assets: { logo: null, favicon: null, mark: null }, features: { taskBoard: true, projects: true, skills: true, auditLog: true }, auth: { sessions: true, sso: { enabled: false, displayName: null }, firstRun: false } } };
  if (p === '/api/principals/me') return ok({ principal: ME, scopes: ['root'], delegableScopes: ['root'], settingsSurfaces: null });
  if (p === '/api/knowledge-sources') return ok({ sources: [SOURCE] });
  if (p === '/api/knowledge-queries') return ok({ coverage: { consulted: [SOURCE.id], answered: [SOURCE.id], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] }, groups: [{ sourceId: SOURCE.id, sourceSlug: 'team-notes', results: [{ handle: 'kh.drill', title: 'Release runbook', snippet: 'A short note with one diagram.', contentKind: 'docs', category: 'relaybrain:note', compartment: { id: 'kf:shared', label: 'Shared' }, score: 0.8 }] }], auditRef: 'ka_' + '0'.repeat(32) });
  if (p === '/api/knowledge-contents') return { status: 200, body: { success: true, protocol_version: 2, status: 'content', content_base64: b64(note), sha256: 'a'.repeat(64), offset: 0, byteLength: Buffer.byteLength(note), totalBytes: Buffer.byteLength(note), truncated: false, provenance: { sourceId: SOURCE.id, compartment: { id: 'kf:shared', label: 'Shared' }, contentKind: 'docs', category: 'relaybrain:note' }, retrieval: { status: 'complete', reasons: [] }, auditRef: '11111111-1111-4111-8111-111111111111' } };
  return ok({ items: [], tasks: [], reports: [], projects: [], connectors: [], principals: [ME], plugins: [] });
}

async function serve(page, { note = NOTE, frameMissing = false } = {}) {
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const p = url.pathname;
    if (p.startsWith('/api/')) { const { status, body } = api(p, note); return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }); }
    if (p.startsWith('/socket.io') || p.startsWith('/ws')) return route.abort();
    if (p === `${BASE}diagram-frame.html`) {
      if (frameMissing) return route.fulfill({ status: 404, contentType: 'text/plain', body: 'gone' });
      return route.fulfill({ status: 200, contentType: 'text/html', headers: { 'Content-Security-Policy': FRAME_CSP, 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff' }, body: fs.readFileSync(path.join(dist, 'diagram-frame.html')) });
    }
    const file = p.startsWith(BASE) ? p.slice(BASE.length) : '';
    let full = path.join(dist, file);
    if (!file || !fs.existsSync(full) || fs.statSync(full).isDirectory()) full = path.join(dist, 'index.html');
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(full)] || 'application/octet-stream', headers: { 'Content-Security-Policy': DASHBOARD_CSP, 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff' }, body: fs.readFileSync(full) });
  });
}

/** In the dashboard page: open our own sandboxed frame and send it crafted requests (the frame's real entry point). */
async function probeFrame(page, requests) {
  return page.evaluate(async ([url, reqs]) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.style.cssText = 'position:fixed;left:-10000px;width:1024px;height:768px;visibility:hidden';
    frame.src = url;
    const answers = new Map();
    let ready = false; let readyOrigin = null;
    window.addEventListener('message', (event) => {
      if (event.source !== frame.contentWindow) return;
      if (event.data?.type === 'kn-diagram-ready') { ready = true; readyOrigin = event.origin; }
      if (event.data?.type === 'kn-diagram-result') answers.set(event.data.id, { ...event.data, at: performance.now() });
    });
    document.body.appendChild(frame);
    const until = async (cond, ms) => { const t = performance.now(); while (!cond() && performance.now() - t < ms) await new Promise((r) => setTimeout(r, 50)); return cond(); };
    await until(() => ready, 20000);
    let reach = 'blocked';
    try { reach = frame.contentDocument === null ? 'blocked' : 'READABLE'; void frame.contentWindow.localStorage; reach = 'READABLE'; } catch { /* opaque origin */ }
    // Script-capable MARKUP in an SVG: elements that run or fetch, event-handler attributes, javascript: values.
    // Text nodes that merely spell a payload (Mermaid's strict mode encodes labels) are data, not markup.
    const dangerIn = (svg) => {
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const out = [];
      for (const el of doc.querySelectorAll('*')) {
        const tag = el.localName.toLowerCase();
        if (['script', 'foreignobject', 'iframe', 'img', 'image', 'embed', 'object'].includes(tag)) out.push(`<${tag}>`);
        for (const name of el.getAttributeNames()) {
          const value = el.getAttribute(name) || '';
          if (/^on/i.test(name)) out.push(`${tag}@${name}`);
          if (/javascript:/i.test(value)) out.push(`${tag}@${name}=javascript:`);
        }
      }
      return out;
    };
    const results = [];
    for (const [i, req] of reqs.entries()) {
      const id = 1000 + i; const start = performance.now();
      frame.contentWindow.postMessage({ type: 'kn-diagram-render', id, text: req.text, theme: 'default' }, '*');
      await until(() => answers.has(id), 15000);
      const a = answers.get(id);
      results.push({ name: req.name, answered: !!a, ok: a?.ok ?? null, ms: a ? Math.round(a.at - start) : null, svg: a?.svg ?? null, danger: a?.svg ? dangerIn(a.svg) : [] });
    }
    frame.remove();
    return { ready, readyOrigin, reach, results };
  }, [`${BASE}diagram-frame.html`, requests]);
}

const pad = (n) => '%% ' + 'x'.repeat(n) + '\n';
const INIT_REQUESTS = [
  { name: 'plain flowchart', text: 'flowchart LR\n  A[Start] --> B[End]' },
  { name: 'init loose + htmlLabels', text: '%%{init: {"securityLevel":"loose","maxTextSize":9e9,"htmlLabels":true,"flowchart":{"htmlLabels":true}}}%%\nflowchart LR\n  A["<b>bold</b> label"] --> B' },
  { name: 'init sandbox', text: '%%{init: {"securityLevel":"sandbox"}}%%\nflowchart LR\n  A --> B' },
  { name: 'init maxTextSize 10', text: '%%{init: {"maxTextSize":10}}%%\nflowchart LR\n  A --> B --> C' },
  { name: 'init themeCSS', text: '%%{init: {"themeCSS":"* { background: url(https://evil.example/x) }"}}%%\nflowchart LR\n  A --> B' },
  { name: 'near the cap', text: 'flowchart LR\n  A --> B\n' + pad(19900 - 30) },
];
// Payloads shaped after Mermaid's published advisories (all fixed at or before 11.16.1; pinned 11.17.2).
const ADVISORY_REQUESTS = [
  { name: 'GHSA-8gwm-58g9-j8pw architecture iconText', text: 'architecture-beta\n  service db(database)["<img src=x onerror=alert(1)>"]' },
  { name: 'GHSA-7rqq-prvp-x9jh sequence label', text: 'sequenceDiagram\n  participant A as Alice<img src="x" onerror=alert(2)>\n  A->>A: hi <img src=x onerror=alert(3)>' },
  { name: 'GHSA-ghcm-xqfw-q4vr state classDef', text: 'stateDiagram-v2\n  classDef xss fill:red</style></svg><img src=x onerror=alert(4)>\n  [*] --> S1:::xss' },
  { name: 'GHSA-xcj9-5m2h-648r classDef CSS', text: 'stateDiagram-v2\n  classDef x }*{ background-image: url(https://evil.example/c) }\n  [*] --> S:::x' },
  { name: 'GHSA-87f9-hvmw-gh4p fontFamily CSS', text: '%%{init: {"fontFamily": "x;a{b} :not(&){background:url(https://evil.example/f)}"}}%%\nflowchart LR\n  A --> B' },
  { name: 'GHSA-6x64-9x62-f2gx themeCSS sibling', text: '%%{init: {"themeCSS": "& + * { background: red }"}}%%\ninfo' },
  { name: 'GHSA-3rrr-jr9j-h3q3 architecture __proto__', text: 'architecture-beta\n  group __proto__(cloud)[P]\n  service a(server)[A] in __proto__' },
  { name: 'GHSA-rhh3-jpg6-66xh radar ticks', text: 'radar-beta\n  axis a, b, c\n  curve c1{1,2,3}\n  ticks 1000000000' },
  { name: 'GHSA-2v8p-3f2j-5mp7 xychart loop', text: 'xychart-beta\n  x-axis 1 --> 1\n  y-axis 0 --> 10\n  line [1, 2]' },
  { name: 'GHSA-6m6c-36f7-fhxh gantt excludes', text: 'gantt\n  dateFormat YYYY-MM-DD\n  excludes monday,tuesday,wednesday,thursday,friday,saturday,sunday\n  section S\n  T :a1, 2026-01-01, 3d' },
  { name: 'click javascript href', text: 'flowchart LR\n  A --> B\n  click A href "javascript:alert(5)"\n  click B call alert(6)' },
  { name: 'OWASP label payload', text: 'flowchart LR\n  A["<script>alert(7)</script>"] --> B["<svg onload=alert(8)>"]' },
];

const checks = [];
const check = (browser, name, pass, detail = '') => { checks.push({ browser, name, pass: !!pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'} [${browser}] ${name}${detail ? ' :: ' + detail : ''}`); };
const scriptish = (svg) => /<script[\s>]|<iframe[\s>]|<foreignObject[\s>]|\son[a-z]+\s*=\s*["']|=\s*["']\s*javascript:/i.test(svg || '');

for (const [label, engine] of [['chromium', chromium], ['firefox', firefox]]) {
  const browser = await engine.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('relayhall_token', 'drill-token'); } catch { /* storage refused */ } });
    const page = await ctx.newPage();
    const dialogs = []; const consoleErrors = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
    page.on('pageerror', (e) => consoleErrors.push('pageerror ' + String(e.message).slice(0, 200)));
    await serve(page);
    await page.goto(ORIGIN + BASE + 'knowledge', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);

    // spike + init
    const init = await probeFrame(page, INIT_REQUESTS);
    check(label, 'spike: frame loaded its script and answered ready', init.ready);
    check(label, 'spike: frame origin is opaque', init.readyOrigin === 'null', `origin=${init.readyOrigin}`);
    check(label, 'spike: dashboard cannot reach into the frame', init.reach === 'blocked', init.reach);
    const r = Object.fromEntries(init.results.map((x) => [x.name, x]));
    check(label, 'spike: a flowchart is drawn', r['plain flowchart']?.ok === true && /<svg[\s>]/.test(r['plain flowchart'].svg || ''), `ms=${r['plain flowchart']?.ms}`);
    const loose = r['init loose + htmlLabels'];
    check(label, 'init: loose/htmlLabels directive has no effect (no foreignObject)', loose?.ok === true && !/foreignObject/i.test(loose.svg) && !/<b>/.test(loose.svg));
    const sandbox = r['init sandbox'];
    check(label, 'init: securityLevel sandbox directive has no effect (an SVG, not an iframe)', sandbox?.ok === true && /^\s*<svg/i.test(sandbox.svg) && !/<iframe/i.test(sandbox.svg));
    check(label, 'init: maxTextSize 10 directive has no effect (still drawn)', r['init maxTextSize 10']?.ok === true);
    check(label, 'init: themeCSS directive has no effect', r['init themeCSS']?.ok === true && !/evil\.example/.test(r['init themeCSS'].svg));
    check(label, 'cap: a diagram just under the cap is drawn', r['near the cap']?.ok === true, `ms=${r['near the cap']?.ms}`);
    fs.writeFileSync(path.join(outDir, `${label}-init.json`), JSON.stringify(init.results.map(({ svg, ...rest }) => ({ ...rest, svgBytes: svg?.length ?? 0, foreignObject: /foreignObject/i.test(svg || '') })), null, 2));

    // advisories
    const adv = await probeFrame(page, ADVISORY_REQUESTS);
    for (const x of adv.results) check(label, `advisory: ${x.name}: answered in bounded time, no script-capable markup in the SVG`, x.answered && x.danger.length === 0, `ok=${x.ok} ms=${x.ms}${x.danger.length ? ' danger=' + x.danger.join(',') : ''}`);
    fs.writeFileSync(path.join(outDir, `${label}-advisory.json`), JSON.stringify(adv.results.map(({ svg, ...rest }) => ({ ...rest, svgBytes: svg?.length ?? 0 })), null, 2));
    for (const x of adv.results) if (x.svg) fs.writeFileSync(path.join(outDir, `${label}-advisory-${x.name.split(' ')[0]}.svg`), x.svg);

    // the reader: search, open the note, the diagram becomes an image
    await page.fill('input[aria-label="Search knowledge"]', 'runbook');
    await page.click('button[type="submit"]');
    await page.click('button.knowledge-title');
    const img = await page.waitForSelector('img.kn-diagram-image', { timeout: 30000 }).catch(() => null);
    check(label, 'reader: the note\'s diagram is shown as an image', !!img);
    if (img) {
      const facts = await img.evaluate(async (el) => { await el.decode().catch(() => undefined); return { src: el.getAttribute('src'), w: el.naturalWidth, h: el.naturalHeight }; });
      const svg = Buffer.from((facts.src || '').replace(/^data:image\/svg\+xml;base64,/, ''), 'base64').toString('utf8');
      check(label, 'reader: data: SVG image that decodes', /^data:image\/svg\+xml;base64,/.test(facts.src || '') && facts.w > 0 && facts.h > 0, `${facts.w}x${facts.h}`);
      check(label, 'reader: no script, foreignObject or javascript: in the image', !scriptish(svg) && !/foreignObject/i.test(svg));
      await page.screenshot({ path: path.join(outDir, `${label}-reader.png`) });
    }
    check(label, 'no dialog was raised anywhere', dialogs.length === 0, dialogs.join(' | '));
    const csp = consoleErrors.filter((e) => /Content.Security.Policy|CSP|blocked/i.test(e));
    check(label, 'no CSP violation in the console', csp.length === 0, csp.join(' | '));
    fs.writeFileSync(path.join(outDir, `${label}-console.txt`), consoleErrors.join('\n'));
    await ctx.close();

    // fallback: the frame page is missing, so the block stays code
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx2.addInitScript(() => { try { localStorage.setItem('relayhall_token', 'drill-token'); } catch { /* storage refused */ } });
    const page2 = await ctx2.newPage();
    await serve(page2, { frameMissing: true });
    await page2.goto(ORIGIN + BASE + 'knowledge', { waitUntil: 'domcontentloaded' });
    await page2.waitForTimeout(1000);
    await page2.fill('input[aria-label="Search knowledge"]', 'runbook');
    await page2.click('button[type="submit"]');
    await page2.click('button.knowledge-title');
    const note = await page2.waitForSelector('.kn-diagram-note', { timeout: 40000 }).catch(() => null);
    const code = await page2.$('.kn-diagram pre code');
    check(label, 'fallback: frame missing -> the diagram is shown as code', !!note && !!code && !(await page2.$('img.kn-diagram-image')));
    await ctx2.close();
  } finally {
    await browser.close();
  }
}
fs.writeFileSync(path.join(outDir, 'checks.json'), JSON.stringify(checks, null, 2));
const failed = checks.filter((c) => !c.pass);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
