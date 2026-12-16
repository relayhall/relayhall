#!/usr/bin/env node
// Run node qa/session-disclosure-drill.mjs after installing the frontend dependencies
// and Playwright with Chromium. Render the actual SessionsPage with intercepted fixture
// replies only. A page overflow check misses a button covering the next sticky cell.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const { build } = createRequire(new URL('../frontend/package.json', import.meta.url))('esbuild');
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../frontend/', import.meta.url)), loader: 'tsx',
    contents: `
      import './src/index.css';
      import './src/pages/NotificationsPage.css';
      import { createRoot } from 'react-dom/client';
      import { MemoryRouter } from 'react-router-dom';
      import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
      import { SessionsPage } from './src/pages/SessionsPage';
      createRoot(document.getElementById('root')).render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={['/action-center?tab=sessions']}>
            <div className="notifications-page"><div><SessionsPage embedded /></div></div>
          </MemoryRouter>
        </QueryClientProvider>);
    `,
  },
  bundle: true, write: false, outdir: 'out', jsx: 'automatic',
  loader: { '.woff2': 'dataurl' },
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
});

const sessions = ['rhp_abcdefghijklmnopqrstuvwxy0', 'short', 'W'.repeat(128)].map(sessionRef => ({
  sessionRef, connectorId: 'fixture', connectorHandle: 'Example', sourceProduct: 'vscode',
  state: 'active', startedAt: '2026-01-10T12:00:00Z', lastSeenAt: '2026-01-10T12:05:00Z',
  eventCount: 6, models: ['sample'], totalTokens: 10, linkedTasks: [],
}));
// Fractional glyph advances reproduce the measured 156 px compact control.
const browser = await chromium.launch({ args: ['--font-render-hinting=none'] });
try {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => console.error(error.message));
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    if (!path.startsWith('/api/telemetry/')) return route.abort();
    return route.fulfill({ json: { success: true, sources: [], sessions, total: sessions.length, events: [] } });
  });
  await page.goto('http://fixture.invalid/');
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith('.css')).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith('.js')).text });
  const table = page.locator('.telemetry-table--sessions');
  const buttons = table.locator('.telemetry-disclosure');
  await buttons.first().waitFor();
  await page.evaluate(async () => {
    await document.fonts.load('14px "IBM Plex Mono"');
    await document.fonts.ready;
  });
  for (const theme of ['relay-dark', 'relay-light', 'high-contrast']) {
    await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
    for (const [width, height] of [[390, 844], [900, 920], [1280, 900], [1860, 1080]]) {
      await page.setViewportSize({ width, height });
      for (const expanded of [false, true]) {
        if (expanded) await page.locator('.scroll-table-expand').click();
        const scroller = page.locator(expanded ? '.table-expand-dialog-body' : '.scroll-table-viewport');
        await scroller.waitFor();
        await buttons.first().scrollIntoViewIfNeeded();
        // The renderer shortens real references. Stress the CSS with a deliberately
        // unshortened value as well, without changing the production formatter.
        await buttons.last().locator('.telemetry-mono').evaluate((el, value) => el.textContent = value, sessions[2].sessionRef);
        const bounds = await buttons.evaluateAll(elements => elements.map(button => {
          const cell = button.closest('th');
          const state = cell.nextElementSibling;
          const box = el => el.getBoundingClientRect();
          const glyph = box(state.querySelector('.session-glyph'));
          const hit = document.elementFromPoint(glyph.x + glyph.width / 2, glyph.y + glyph.height / 2);
          const label = button.querySelector('.telemetry-mono');
          return {
            cell: box(cell).width, button: box(button).width, gap: box(state).left - box(button).right,
            chevron: box(button.querySelector('svg')).width, stateVisible: state.contains(hit),
            clipped: label.scrollWidth > label.clientWidth,
          };
        }));
        console.log(theme, width, expanded ? 'expanded' : 'inline', JSON.stringify(bounds[0]));
        assert.equal(bounds.length, sessions.length);
        assert.equal(bounds[0].cell, width === 390 ? 116 : expanded && width >= 1280 ? 192 : 164);
        for (const row of bounds) {
          assert.ok(row.gap >= 4, 'The Session control and its focus ring must fit before State');
          assert.equal(row.chevron, 16);
          assert.ok(row.stateVisible);
        }
        assert.equal(bounds[1].clipped, false);
        assert.equal(bounds[2].clipped, true);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        assert.equal(bounds[0].clipped, width === 390);
        const key = table.getByRole('button', { name: 'rhp_abcdefghij…', exact: true });
        await key.press('Enter');
        assert.equal(await key.getAttribute('aria-expanded'), 'true');
        assert.ok(await key.evaluate(el => el.matches(':focus-visible') &&
          getComputedStyle(el).outlineStyle !== 'none' && !!document.getElementById(el.getAttribute('aria-controls'))));
        await key.press('Space');
        assert.equal(await key.getAttribute('aria-expanded'), 'false');
        const scroll = await scroller.evaluate(frame => {
          const first = frame.querySelector('.telemetry-session-ref');
          const left = () => first.getBoundingClientRect().left;
          const before = left();
          frame.scrollLeft = 120;
          const result = { moved: frame.scrollLeft, leftDelta: left() - before,
            pinnedState: getComputedStyle(first.nextElementSibling).position === 'sticky' };
          frame.scrollLeft = 0;
          return result;
        });
        if (width === 390) assert.ok(scroll.moved > 0);
        assert.ok(Math.abs(scroll.leftDelta) < 1);
        assert.equal(scroll.pinnedState, width !== 390);
        if (expanded) await page.keyboard.press('Escape');
      }
    }
  }
} finally {
  await browser.close();
}
