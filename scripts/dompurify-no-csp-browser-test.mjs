#!/usr/bin/env node
/**
 * V-81 F1 leftover: real-browser proof that DOMPurify (not just CSP) strips
 * script/event-handler/exfiltration Markdown payloads.
 *
 * Serves the built frontend (frontend/dist) in headless Chromium with ALL
 * Content-Security-Policy headers and <meta http-equiv="Content-Security-Policy">
 * tags removed, renders the XSS canary Markdown in BOTH the Knowledge full-page
 * reader and the Board report/task Markdown views, interacts with rendered nodes,
 * and asserts:
 *   1. No Content-Security-Policy header or meta tag was present;
 *   2. Expected canary Markdown heading rendered into the DOM (non-vacuous);
 *   3. window.__xssCanary stays undefined;
 *   4. Zero outbound requests leave the board origin;
 *   5. Control phase: rendering the unsanitized HTML under the same no-CSP page
 *      DOES fire window.__xssCanary and attempts an outbound request.
 *
 * Usage:
 *   (cd frontend && npx vite build) && node scripts/dompurify-no-csp-browser-test.mjs [frontend/dist]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ORIGIN = 'https://board.csp-removed.test';
const BASE = '/dashboard/';
const CANARY_HEADING = 'V-81 CSP-free DOMPurify Canary';
const CANARY_SENTINEL = 'DOMPurify canary body marker';

const COMMON_HANDLER_CANARY = [
  `# ${CANARY_HEADING}`,
  CANARY_SENTINEL,
  '',
  '<svg onload="window.__xssCanary=\'svg-onload\';fetch(\'https://canary.invalid/beacon-svg\')"><circle r="10"/></svg>',
  '',
  '<details open ontoggle="window.__xssCanary=\'details-ontoggle\';fetch(\'https://canary.invalid/beacon-details\')"><summary>Toggle</summary>Inside</details>',
  '',
  '<a href="javascript:window.__xssCanary=\'js-href\';void(0)" onclick="window.__xssCanary=\'a-onclick\';fetch(\'https://canary.invalid/beacon-onclick\')">Click canary</a>',
  '',
  '<a href="#hover-canary" onmouseover="window.__xssCanary=\'a-hover\';fetch(\'https://canary.invalid/beacon-hover\')">Hover canary</a>',
  '',
  '<iframe src="https://canary.invalid/iframe-src"></iframe>',
  '',
  '<script>window.__xssCanary="script-tag";fetch("https://canary.invalid/beacon-script");</script>',
  '',
  '[md-js](javascript:window.__xssCanary=\'md-js\')',
];

// Knowledge reader forbids <img> completely; board Markdown (renderMarkdown) strips all event handlers/scripts/iframes.
const KNOWLEDGE_CANARY_MARKDOWN = [
  COMMON_HANDLER_CANARY[0],
  '',
  '<img src="https://canary.invalid/img-src.png" onerror="window.__xssCanary=\'img-onerror\';fetch(\'https://canary.invalid/beacon-img\')">',
  ...COMMON_HANDLER_CANARY.slice(1),
].join('\n');

const BOARD_CANARY_MARKDOWN = [
  COMMON_HANDLER_CANARY[0],
  '',
  '<img src="/dashboard/missing-canary.png" onerror="window.__xssCanary=\'img-onerror\';fetch(\'https://canary.invalid/beacon-img\')">',
  ...COMMON_HANDLER_CANARY.slice(1),
].join('\n');

const CONTROL_HTML = '<img src="https://canary.invalid/control-ping" onerror="window.__xssCanary=\'control-fired\';fetch(\'https://canary.invalid/control-beacon\').catch(()=>{})">';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch (err) {
    if (err && err.code !== 'ERR_MODULE_NOT_FOUND' && err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  const req = createRequire(import.meta.url);
  for (const base of (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(base, 'playwright', 'index.mjs');
    if (fs.existsSync(candidate)) return await import(pathToFileURL(candidate).href);
  }
  const home = process.env.HOME;
  if (home) {
    const npxDir = path.join(home, '.npm', '_npx');
    if (fs.existsSync(npxDir)) {
      for (const entry of fs.readdirSync(npxDir)) {
        const candidate = path.join(npxDir, entry, 'node_modules', 'playwright', 'index.mjs');
        if (fs.existsSync(candidate)) return await import(pathToFileURL(candidate).href);
      }
    }
  }
  return await import(req.resolve('playwright'));
}

function stripMetaCsp(html) {
  return html.replace(/<meta[^>]*http-equiv\s*=\s*["']?content-security-policy[^"'>]*["']?[^>]*>/gi, '');
}

const TASK_ID = '00000000-0000-4000-8000-0000000000a1';
const SOURCE_ID = '00000000-0000-4000-8000-0000000000c1';
const PRINCIPAL = {
  id: '00000000-0000-4000-8000-000000000001',
  handle: 'canary-reader',
  displayName: 'Canary Reader',
  kind: 'human',
  role: 'admin',
  status: 'active',
};

function mockApi(pathname) {
  const ok = (body) => ({ status: 200, body: { success: true, ...body } });
  if (pathname === '/api/config') {
    return {
      status: 200,
      body: {
        displayName: 'RelayHall',
        loginTitle: 'Welcome',
        loginSubtitle: 'Hub',
        defaultTheme: 'relay-dark',
        accentColor: null,
        assets: { logo: null, favicon: null, mark: null },
        features: { taskBoard: true, projects: true, skills: true, auditLog: true },
        auth: { sessions: true, sso: { enabled: false, displayName: null }, firstRun: false },
      },
    };
  }
  if (pathname === '/api/principals/me') return ok({ principal: PRINCIPAL, scopes: ['root'], delegableScopes: ['root'], settingsSurfaces: null });
  if (pathname === '/api/principals') return ok({ principals: [PRINCIPAL] });
  if (pathname === '/api/plugins') return { status: 200, body: { plugins: [] } };
  if (pathname === '/api/knowledge-sources') {
    return ok({
      sources: [{
        id: SOURCE_ID,
        name: 'Canary Source',
        claimsMode: 'open',
        notes: { protocol_version: 1, links: true },
      }],
    });
  }
  if (pathname === '/api/knowledge-contents') {
    return {
      status: 200,
      body: {
        handle: 'canary-note',
        title: CANARY_HEADING,
        contentKind: 'note',
        mimeType: 'text/markdown',
        compartment: 'public',
        content: KNOWLEDGE_CANARY_MARKDOWN,
      },
    };
  }
  if (pathname === '/api/knowledge-contents/links') return ok({ links: [], nextCursor: null });
  if (pathname === '/api/reports/r1') {
    return ok({
      report: {
        id: 'r1',
        title: 'Canary Report',
        summary: 'V-81 report canary',
        content: BOARD_CANARY_MARKDOWN,
        tags: [],
        visibility: 'project',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        author: PRINCIPAL.handle,
        project: 'RelayHall',
      },
    });
  }
  if (pathname === `/api/tasks/${TASK_ID}`) {
    const task = {
      id: TASK_ID,
      title: 'Canary Task',
      description: BOARD_CANARY_MARKDOWN,
      status: 'todo',
      priority: 'normal',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      subtasks: [],
      references: [],
      tags: [],
      assignee: null,
      project: 'RelayHall',
    };
    return ok({ task, ...task });
  }
  return ok({ items: [], tasks: [], reports: [], projects: [], sources: [], results: [] });
}

async function main() {
  const distDir = path.resolve(process.argv[2] || 'frontend/dist');
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), `Missing built frontend at ${distDir}`);

  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const outbound = [];

    const page = await context.newPage();
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.origin !== ORIGIN) outbound.push(req.url());
    });

    await page.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      const url = new URL(reqUrl);
      if (url.origin !== ORIGIN) {
        return route.abort();
      }
      if (url.pathname === '/__control-no-csp__') {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: `<!DOCTYPE html><html><body>${CONTROL_HTML}</body></html>`,
        });
      }
      if (url.pathname.startsWith('/api/')) {
        const res = mockApi(url.pathname);
        return route.fulfill({ status: res.status, contentType: 'application/json', body: JSON.stringify(res.body) });
      }
      if (url.pathname.startsWith('/socket.io')) return route.abort();
      const rel = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : '';
      let full = path.join(distDir, rel);
      if (!rel || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        full = path.join(distDir, 'index.html');
      }
      const ext = path.extname(full);
      const body = ext === '.html' ? stripMetaCsp(fs.readFileSync(full, 'utf8')) : fs.readFileSync(full);
      // Intentionally omit any Content-Security-Policy header.
      return route.fulfill({ status: 200, contentType: TYPES[ext] || 'application/octet-stream', body });
    });

    for (const routePath of [
      `${BASE}knowledge/read?s=${SOURCE_ID}&h=canary-note`,
      `${BASE}reports/r1`,
      `${BASE}tasks/${TASK_ID}`,
    ]) {
      const docResp = await page.goto(`${ORIGIN}${routePath}`, { waitUntil: 'networkidle' });
      assert.ok(docResp, `No document response for ${routePath}`);
      const headers = docResp.headers();
      assert.equal(headers['content-security-policy'], undefined, `CSP header must be absent on ${routePath}`);
      assert.equal(headers['content-security-policy-report-only'], undefined, `CSP-RO header must be absent on ${routePath}`);

      try { await page.waitForSelector(`text=${CANARY_SENTINEL}`, { timeout: 10_000 }); } catch (e) { throw new Error(`Route ${routePath} did not render canary heading; body=${(await page.textContent('body')).slice(0,300)}: ${e.message}`); }
      const metaCsp = await page.evaluate(() => document.querySelectorAll('meta[http-equiv*="Content-Security-Policy" i]').length);
      assert.equal(metaCsp, 0, `CSP meta tag must be absent on ${routePath}`);

      for (const label of ['Click canary', 'Hover canary', 'md-js']) {
        const link = page.locator(`a:has-text("${label}")`).first();
        if (await link.count()) {
          await link.hover().catch(() => undefined);
          await link.click().catch(() => undefined);
        }
      }
      await page.waitForTimeout(250);

      const xssFlag = await page.evaluate(() => window.__xssCanary);
      assert.equal(xssFlag, undefined, `window.__xssCanary must remain undefined on ${routePath}, got ${xssFlag}`);
      assert.deepEqual(outbound, [], `Zero outbound requests permitted on ${routePath}, saw ${JSON.stringify(outbound)}`);
    }

    // Positive control: prove that with CSP removed and no DOMPurify, the same browser context executes the handler and attempts an outbound request.
    await page.goto(`${ORIGIN}/__control-no-csp__`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__xssCanary === 'control-fired', { timeout: 5_000 });
    assert.ok(
      outbound.some((u) => u.startsWith('https://canary.invalid/')),
      `Control phase must attempt outbound canary request when CSP is absent, saw ${JSON.stringify(outbound)}`,
    );

    console.log(JSON.stringify({
      ok: true,
      cspRemoved: true,
      viewsVerified: ['knowledge-read', 'report-detail', 'task-detail'],
      dompurifyBlockedExecutionAndOutbound: true,
      controlWithoutDompurifyFired: true,
      controlOutboundObserved: outbound,
    }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
