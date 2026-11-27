// @vitest-environment jsdom
/**
 * Create Project › Owner: the selector is the control-kit Select (card
 * 08f0ee70 item 3, an E802 review leftover), and the modal's own stylesheet
 * does not paint over the kit.
 *
 * A kit class on the element proves little by itself: the modal styles every
 * select in a field with a more specific rule, which would still win over the
 * kit's `.form-select`. So the second half reads the kit's skin properties from
 * the kit rule itself (styles/forms.css) and requires that no rule of the
 * modal's stylesheet that reaches the rendered select declares any of them.
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CreateProjectModal } from './CreateProjectModal';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8').replace(/@import[^;]+;/g, '');
const forms = read('src/styles/forms.css').replace(/\/\*[\s\S]*?\*\//g, '');
const modalCss = read('src/components/projects/CreateProjectModal.css');

/** The property names the kit's own `.form-select` rule declares. */
function kitSkin(): string[] {
  const body = /(?:^|\n)\.form-select \{([^}]*)\}/.exec(forms)?.[1];
  expect(body, 'the kit .form-select rule').toBeTruthy();
  return Array.from(body!.matchAll(/(?:^|;|\{)\s*([a-z-]+)\s*:/g), (m) => m[1]);
}

/** The declarations of `cssText` as [selector, property] pairs, at-rule wrappers flattened. */
function declarations(cssText: string): Array<[string, string]> {
  const text = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Array<[string, string]> = [];
  for (const match of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const declaration of match[2].split(';')) {
      const name = /^\s*([a-z-]+)\s*:/.exec(declaration)?.[1];
      if (name) out.push([match[1].trim(), name]);
    }
  }
  return out;
}

/** Every declaration of `cssText` that reaches `element` (state pseudo-classes ignored) and re-declares a kit property. */
function overrides(element: Element, cssText: string): string[] {
  const skin = kitSkin();
  return declarations(cssText)
    .filter(([selector]) => selector.split(',').some((part) => {
      const plain = part.replace(/:(focus-visible|focus-within|focus|hover|active|disabled)/g, '').trim();
      try { return plain !== '' && element.matches(plain); } catch { return false; }
    }))
    .filter(([, name]) => skin.some((kit) => name === kit || name.startsWith(`${kit}-`)))
    .map(([selector, name]) => `${selector} { ${name} }`);
}

afterEach(() => cleanup());

const GROUPS = [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Platform team', featured: true }];

describe('Create Project: the Owner selector is the kit Select (08f0ee70 item 3)', () => {
  test('the kit skin names the properties this check reads, so it is not vacuous', () => {
    expect(kitSkin()).toEqual(expect.arrayContaining(['padding', 'background', 'border', 'border-radius', 'min-height']));
  });

  test('it wears the kit class, and no modal rule re-skins it', () => {
    render(<CreateProjectModal onClose={vi.fn()} onCreate={vi.fn()} ownerGroups={GROUPS} />);
    const owner = screen.getByLabelText('Owner');
    expect(owner.tagName).toBe('SELECT');
    expect(owner).toHaveClass('form-select');
    expect(overrides(owner, modalCss)).toEqual([]);
  });
});
