/**
 * PHONE-WIDTH OVERFLOW RULES, PINNED AT THE STYLESHEET (E461).
 *
 * The Action Center page scrolled sideways on a phone: its five-tab row was wider
 * than the screen and the shell (`.main-content`, `overflow-y: auto`) turned
 * that into a sideways scroll of the whole page. The census in
 * `scripts/mobile-overflow-census.mjs` (a real browser, 375 and 320 px) found
 * more pages with the same fault. Vitest applies no CSS, so each cure is pinned
 * here the way `Sidebar.geometry.test.ts` pins the sidebar: read the stylesheet
 * from disk, check the rule. The browser census proves the pixels; these pins
 * keep the cause from coming back unnoticed between census runs.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (relative: string) => readFileSync(join(HERE, '..', relative), 'utf-8').replace(/\r\n/g, '\n');

function rule(css: string, selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `${selector} is missing`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('\n}', start));
}

describe('the Action Center page frame', () => {
  const css = read('pages/NotificationsPage.css');
  test('the view switch is capped at its column, and the page may shrink below its content', () => {
    expect(css.length).toBeGreaterThan(500);
    expect(rule(css, '.notifications-page-tabs')).toMatch(/max-width:\s*100%/);
    expect(rule(css, '.notifications-page')).toMatch(/min-width:\s*0/);
  });
});

describe('the Timeline Scope control (card 4ce9c619, owner E1436)', () => {
  // "My work" ran past the control's right edge: the control was stretched to a
  // 220 px grid column narrower than its two labels. It now keeps its content
  // width on its own row, is capped at that row, and wraps inside its shell.
  // The capture harness measures the pixels; this pins the cause.
  const css = read('components/notifications/TimelinePanel.css');
  test('sized to its content and capped at its row', () => {
    const body = rule(css, '.timeline-panel-scope');
    expect(body).toMatch(/align-self:\s*flex-start/);
    expect(body).toMatch(/max-width:\s*100%/);
  });
  test('options that do not fit wrap inside the shell, never clip or scroll', () => {
    const body = rule(css, '.timeline-panel-group .timeline-panel-scope');
    expect(body).toMatch(/flex-wrap:\s*wrap/);
    expect(body).toMatch(/overflow:\s*visible/);
  });
  test('the scope row spans the whole filter grid', () => {
    expect(rule(css, '.timeline-panel-group--wide')).toMatch(/grid-column:\s*1 \/ -1/);
  });
});

describe('the Timeline rows', () => {
  test('a long unbroken word in a row wraps inside the row', () => {
    expect(rule(read('components/notifications/TimelinePanel.css'), '.timeline-panel-item-body')).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

describe('the dashboard system status grid', () => {
  const css = read('components/dashboard/SystemStatus.css');
  test('its two columns may shrink below their content and the label wraps', () => {
    expect(rule(css, '.system-status-grid')).toMatch(/grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
    expect(rule(css, '.system-status-item')).toMatch(/min-width:\s*0/);
    expect(rule(css, '.system-status-label')).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

describe('the Personalities header', () => {
  test('the title row wraps instead of running past the viewport', () => {
    const body = rule(read('pages/PersonalitiesPage.css'), '.personalities-title');
    expect(body).toMatch(/flex-wrap:\s*wrap/);
    expect(body).toMatch(/max-width:\s*100%/);
  });
});

describe('the knowledge source registration file input', () => {
  test('the native file input may shrink to its column', () => {
    const css = read('components/services/KnowledgeSourceRegistrationPanel.css');
    expect(css).toMatch(/\.ksr-file input\[type="file"\] \{[^}]*min-width:\s*0[^}]*max-width:\s*100%/);
  });
});

function mediaBlock(css: string, maxWidth: number): string {
  const marker = `@media (max-width: ${maxWidth}px) {`;
  const start = css.indexOf(marker);
  expect(start, `${marker} is missing`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  const open = css.indexOf('{', start);
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unclosed ${marker}`);
}

function ruleInMedia(css: string, maxWidth: number, selector: string): string {
  const block = mediaBlock(css, maxWidth);
  const start = block.indexOf(`\n  ${selector} {`);
  expect(start, `${selector} inside max-width: ${maxWidth}px is missing`).toBeGreaterThanOrEqual(0);
  return block.slice(start, block.indexOf('\n  }', start));
}

describe('control-kit link buttons', () => {
  test('.btn suppresses default link underlines for Link-based buttons', () => {
    expect(rule(read('components/Button.css'), '.btn')).toMatch(/text-decoration:\s*none/);
  });
});

describe('the Skills Registry mobile layout', () => {
  const css = read('pages/SkillsPage.css');

  test('clears the fixed top chrome below 1280px', () => {
    const tabletHeader = ruleInMedia(css, 1279, '.skills-page-header');
    expect(tabletHeader).toMatch(/padding-top:\s*calc\(14px \+ 44px \+ var\(--space-3\)\)/);
    const mobileHeader = ruleInMedia(css, 768, '.skills-page-header');
    expect(mobileHeader).toMatch(/position:\s*static/);
    expect(mobileHeader).toMatch(/padding:\s*calc\(14px \+ 44px \+ var\(--space-3\)\)/);
  });

  test('the view toggle wraps and the controls stack full-width on phone widths', () => {
    const toggle = ruleInMedia(css, 768, '.skills-view-toggle');
    expect(toggle).toMatch(/flex-wrap:\s*wrap/);
    const controls = ruleInMedia(css, 768, '.skills-page-controls');
    expect(controls).toMatch(/flex-direction:\s*column/);
    expect(controls).toMatch(/align-items:\s*stretch/);
    expect(ruleInMedia(css, 768, '.skills-search')).toMatch(/width:\s*100%/);
    expect(ruleInMedia(css, 768, '.skills-category-filter')).toMatch(/width:\s*100%/);
    expect(ruleInMedia(css, 768, '.skills-category-filter .sort-select')).toMatch(/width:\s*100%/);
    expect(ruleInMedia(css, 768, '.skills-page-controls .filter-toggle')).toMatch(/width:\s*100%/);
  });

  test('the grid sizes rows to content and overrides the global 44px [role=button] floor on cards', () => {
    expect(rule(css, '.skills-grid')).toMatch(/grid-auto-rows:\s*max-content/);
    const mobileGrid = ruleInMedia(css, 768, '.skills-grid');
    expect(mobileGrid).toMatch(/grid-auto-rows:\s*max-content/);
    expect(mobileGrid).toMatch(/overflow-y:\s*visible/);
    expect(ruleInMedia(css, 768, '.skill-card[role="button"]')).toMatch(/min-height:\s*auto/);
  });
});

describe('the ObjectPageShell mobile chrome clearance', () => {
  test('offsets the shell and state view below the fixed 14px + 44px top bar at <= 1279px', () => {
    const css = read('components/objectPage/ObjectPageShell.css');
    const block = mediaBlock(css, 1279);
    expect(block).toMatch(/\.object-page,\s*\n\s*\.object-page-state\s*\{[^}]*margin-top:\s*max\(0px,\s*calc\(14px \+ 44px \+ var\(--space-2\) - var\(--page-inset, 0px\)\)\)/);
  });
});

describe('RH-FINAL.2 top chrome clearance across routed pages below 1280px', () => {
  test('SettingsPage and AdminFrame clear the fixed 14px + 44px bar below 1280px', () => {
    const block = mediaBlock(read('pages/SettingsPage.css'), 1279);
    expect(block).toMatch(/\.settings-page\s*\{[^}]*padding-top:\s*calc\(14px \+ 44px \+ var\(--space-3\)\)/);
  });

  test('Blueprints, Personalities, Reports, Tools, Team, BlueprintBuilder, Tasks (tablet), TaskDetail, and narrow card pages clear top chrome below 1280px', () => {
    expect(mediaBlock(read('pages/BlueprintsPage.css'), 1279)).toMatch(/\.blueprints-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/PersonalitiesPage.css'), 1279)).toMatch(/\.personalities-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/PersonalityDetailPage.css'), 1279)).toMatch(/\.personality-detail-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/ReportsPage.css'), 1279)).toMatch(/\.reports-page,\s*\n\s*\.report-detail-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/ToolsPage.css'), 1279)).toMatch(/\.tools-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/AdministrationPages.css'), 1279)).toMatch(/\.admin-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/BlueprintBuilderPage.css'), 1279)).toMatch(/\.blueprint-builder-page\s*\{[^}]*padding-top:/);
    expect(read('pages/TaskDetailPage.css')).toMatch(/@media \(max-width: 1279px\) \{[\s\S]*?\.task-detail-page-header\s*\{[^}]*(?:padding-top|padding-block-start):/);
    expect(mediaBlock(read('pages/IdentityDetailPage.css'), 1279)).toMatch(/\.idd-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/OAuthConsentPage.css'), 1279)).toMatch(/\.oauth-consent\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/CliHandoffPage.css'), 1279)).toMatch(/\.cho-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/GatewayVerifyPage.css'), 1279)).toMatch(/\.gwv-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('pages/ApprovalsBatchReviewPage.css'), 1279)).toMatch(/\.abr-page\s*\{[^}]*padding-top:/);
    expect(read('pages/TasksPage.css')).toMatch(/@media \(min-width: 768px\) and \(max-width: 1279px\) \{[^}]*\.tasks-page-header\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('styles/responsive-phase3.css'), 1279)).toMatch(/\.audit-page,[\s\S]*\.stats-page\s*\{[^}]*padding-top:/);
    expect(mediaBlock(read('styles/responsive-phase3.css'), 1279)).toMatch(/\.projects-page-header\s*\{[^}]*padding-top:/);
  });

  test('KnowledgeReadPage.css uses canon responsive breakpoints without 1100px/760px warnings', () => {
    const css = read('pages/KnowledgeReadPage.css');
    expect(css).not.toMatch(/@media \(max-width: 1100px\)/);
    expect(css).not.toMatch(/@media \(max-width: 760px\)/);
    expect(css).toMatch(/@media \(max-width: 1023px\)/);
    expect(css).toMatch(/@media \(max-width: 768px\)/);
  });
});
