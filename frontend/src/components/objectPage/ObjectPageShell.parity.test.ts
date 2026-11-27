/**
 * ONE ANSWER PER PROPERTY FOR THE PROJECT PAGE'S FRAME (design SK-S2; the
 * SK-S1 leftover "duplicated header CSS").
 *
 * The Project page is drawn in the shared shell with `classPrefix
 * "project-detail"`, so each frame element carries both an `object-page-*`
 * class (ObjectPageShell.css, the owner) and its `project-detail-*` class
 * (ProjectDetailView.css, kept because tests and drills pin its rules, design
 * section 5.1). Two stylesheets of equal specificity whose load order is not
 * fixed must never disagree: for every shell rule, the Project rule on the
 * same part and media declares no property with a different value.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHELL = join(HERE, 'ObjectPageShell.css');
const PROJECT = join(HERE, '..', 'projects', 'ProjectDetailView.css');

interface Rule { media: string | null; selector: string; declarations: Map<string, string> }

function rules(file: string): Rule[] {
  const css = readFileSync(file, 'utf-8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@import[^;]*;/g, '');
  const found: Rule[] = [];
  const open: Array<{ head: string; bodyStart: number; atRule: boolean }> = [];
  let start = 0;
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] === '{') {
      const head = css.slice(start, i).trim().replace(/\s+/g, ' ');
      open.push({ head, bodyStart: i + 1, atRule: head.startsWith('@') });
      start = i + 1;
    } else if (css[i] === '}') {
      const block = open.pop();
      if (block && !block.atRule) {
        const parent = [...open].reverse().find(candidate => candidate.atRule);
        const declarations = new Map<string, string>();
        for (const part of css.slice(block.bodyStart, i).split(';')) {
          const colon = part.indexOf(':');
          if (colon > 0) declarations.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim());
        }
        found.push({ media: parent ? parent.head : null, selector: block.head, declarations });
      }
      start = i + 1;
    }
  }
  return found;
}

/** A shell selector spelled with the Project page's own classes. */
const asProject = (selector: string) => selector
  .replace(/\.object-page(?![\w-])/g, '.project-detail-page')
  .replace(/\.object-page-/g, '.project-detail-');

/** Every Project spelling of a shell selector: the header also carries `project-detail-page-header`. */
const twinSelectors = (selector: string) => {
  const mapped = asProject(selector);
  return [mapped, mapped.replace(/\.project-detail-header(?![\w-])/g, '.project-detail-page-header')];
};

const shell = rules(SHELL);
const project = rules(PROJECT);

/** Every property a Project twin of a shell rule declares with a different value. */
function conflictsOf(shellRules: Rule[], projectRules: Rule[]): string[] {
  const conflicts: string[] = [];
  for (const rule of shellRules) {
    const twins = projectRules.filter(other => other.media === rule.media && twinSelectors(rule.selector).includes(other.selector));
    for (const twin of twins) {
      for (const [property, value] of twin.declarations) {
        const mine = rule.declarations.get(property);
        if (mine !== undefined && mine !== value) {
          conflicts.push(`${rule.media ?? 'all'} ${rule.selector} ${property}: shell "${mine}" vs Project "${value}"`);
        }
      }
    }
  }
  return conflicts;
}

describe('the Project frame and the shell agree', () => {
  test('the stylesheets were read and pair up (non-vacuous)', () => {
    expect(shell.length).toBeGreaterThan(25);
    const paired = shell.filter(rule => project.some(other => other.media === rule.media && twinSelectors(rule.selector).includes(other.selector)));
    // header, title, back, heading, layout, nav, nav links, content, state ...
    expect(paired.length).toBeGreaterThanOrEqual(10);
  });

  test('no Project rule on a shell part declares a different value for the same property', () => {
    expect(conflictsOf(shell, project)).toEqual([]);
  });

  test('negative control: a Project twin with a different value is reported', () => {
    const tampered = [...project, { media: null, selector: '.project-detail-page-header', declarations: new Map([['flex-wrap', 'nowrap']]) }];
    expect(conflictsOf(shell, tampered)).toEqual(expect.arrayContaining([expect.stringContaining('.object-page-header flex-wrap')]));
  });
});
