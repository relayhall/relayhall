import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readCss = (rel: string): string => readFileSync(join(SRC_ROOT, rel), 'utf-8').replace(/\r\n/g, '\n');

function ruleBody(css: string, selector: string): string {
  let idx = css.indexOf(selector + ' {');
  if (idx === -1) idx = css.indexOf(selector + ',');
  expect(idx, `Selector ${selector} missing`).toBeGreaterThan(-1);
  const open = css.indexOf('{', idx);
  return css.slice(open + 1, css.indexOf('}', open));
}

describe('Search input focus ring contract (E1520)', () => {
  it.each([
    ['pages/ToolsPage.css', '.tools-search-wrap'],
    ['pages/PrincipalsPage.css', '.principals-search'],
    ['pages/AdministrationPages.css', '.admin-catalog-search'],
    ['pages/PersonalitiesPage.css', '.personalities-search-box'],
  ])('%s moves the rounded focus ring onto %s and suppresses the inner input box-shadow', (rel, wrapper) => {
    const css = readCss(rel);
    const focusWithin = ruleBody(css, `${wrapper}:focus-within`);
    expect(focusWithin).toContain('border-color: var(--border-accent)');
    expect(focusWithin).toContain('box-shadow: var(--focus-ring)');

    const inputResetSelector = `${wrapper} input:focus,\n${wrapper} input:focus-visible`;
    const inputReset = ruleBody(css, inputResetSelector);
    expect(inputReset).toContain('outline: none');
    expect(inputReset).toContain('box-shadow: none');
  });

  it('ProjectDetailView.css skill-picker-search moves focus onto the container and clears inner input ring', () => {
    const css = readCss('components/projects/ProjectDetailView.css');
    const focusWithin = ruleBody(css, '.skill-picker-search:focus-within');
    expect(focusWithin).toContain('var(--border-accent)');
    const inputReset = ruleBody(css, '.skill-picker-search input:focus,\n.skill-picker-search input:focus-visible');
    expect(inputReset).toContain('outline: none');
    expect(inputReset).toContain('box-shadow: none');
  });

  it.each([
    ['components/tasks/FilterBar.css', '.filter-bar-search-input:focus,\n.filter-bar-search-input:focus-visible'],
    ['components/tasks/FilterBar.css', '.filter-dropdown-search-input:focus,\n.filter-dropdown-search-input:focus-visible'],
    ['pages/ReportsPage.css', '.reports-search-input:focus,\n.reports-search-input:focus-visible'],
    ['pages/ReportsPage.css', '.reports-project-filter-search-input:focus,\n.reports-project-filter-search-input:focus-visible'],
    ['pages/ProjectsPage.css', '.projects-page-projects-search .search-input:focus,\n.projects-page-projects-search .search-input:focus-visible'],
    ['pages/SkillsPage.css', '.skills-search .search-input:focus,\n.skills-search .search-input:focus-visible'],
    ['styles/shared-components.css', '.projects-search .search-input:focus,\n.projects-search .search-input:focus-visible'],
    ['pages/KnowledgePage.css', '.knowledge-query input:focus-visible'],
    ['pages/StatsPage.css', '.stats-subject-search-input:focus-visible'],
    ['pages/KnowledgeGraphPage.css', '.knowledge-graph-search-input:focus-visible'],
    ['components/knowledge/KnowledgeVaultGraphTab.css', '.kv-galaxy-search-input:focus-visible'],
  ])('%s uses semantic var(--focus-ring) + var(--border-accent) on %s', (rel, selector) => {
    const css = readCss(rel);
    const body = ruleBody(css, selector);
    expect(body).toContain('outline: none');
    expect(body).toContain('var(--focus-ring)');
    expect(body).toContain('var(--border-accent)');
    expect(body).not.toContain('var(--accent-soft)');
  });
});
