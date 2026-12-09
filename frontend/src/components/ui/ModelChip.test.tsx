// @vitest-environment jsdom
// Sessions table design (card 3e6f46b8) and Verifier condition C1: the effort
// suffix is split ONLY for a product known to suffix (Antigravity), never when
// the session stated its efforts separately; real names ending in an effort
// word stay whole; the full name is always the title.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { BoardCallsMarker, ModelChip, splitModelEffort } from './ModelChip';
import { splitsEffortSuffix } from '../telemetry/sessionGlyphs';

afterEach(cleanup);

describe('splitModelEffort (the mechanics)', () => {
  test('cuts a closed-list effort suffix only', () => {
    expect(splitModelEffort('gemini-4-hydrogen-high')).toEqual({ base: 'gemini-4-hydrogen', effort: 'high' });
    expect(splitModelEffort('gemini-4-hydrogen-xhigh')).toEqual({ base: 'gemini-4-hydrogen', effort: 'xhigh' });
    expect(splitModelEffort('gemini-4-argon-medium')).toEqual({ base: 'gemini-4-argon', effort: 'medium' });
    expect(splitModelEffort('gpt-6-max')).toEqual({ base: 'gpt-6', effort: 'max' });
  });

  test('a name without a closed-list suffix is untouched', () => {
    expect(splitModelEffort('claude-opus-5-5')).toEqual({ base: 'claude-opus-5-5', effort: null });
    expect(splitModelEffort('gemini-4-flash-turbo')).toEqual({ base: 'gemini-4-flash-turbo', effort: null });
    expect(splitModelEffort('high')).toEqual({ base: 'high', effort: null });
  });

  test('[V-190 c] trims whitespace, normalizes suffix casing, and refuses degenerate punctuation bases', () => {
    expect(splitModelEffort('gemini-4-hydrogen-HIGH')).toEqual({ base: 'gemini-4-hydrogen', effort: 'high' });
    expect(splitModelEffort(' gemini-4-hydrogen-High ')).toEqual({ base: 'gemini-4-hydrogen', effort: 'high' });
    expect(splitModelEffort('--high')).toEqual({ base: '--high', effort: null });
    expect(splitModelEffort(' -high')).toEqual({ base: '-high', effort: null });
    expect(splitsEffortSuffix('Antigravity', [])).toBe(true);
    expect(splitsEffortSuffix('antigravity ', [])).toBe(true);
  });
});

describe('C1: who may split', () => {
  test('only a product known to suffix, and only when no effort was stated separately', () => {
    expect(splitsEffortSuffix('antigravity', undefined)).toBe(true);
    expect(splitsEffortSuffix('antigravity', [])).toBe(true);
    expect(splitsEffortSuffix('antigravity', ['high'])).toBe(false);
    expect(splitsEffortSuffix('codex', [])).toBe(false);
    expect(splitsEffortSuffix('claude-code', [])).toBe(false);
    expect(splitsEffortSuffix('mcp', [])).toBe(false);
    expect(splitsEffortSuffix('gemini-cli', [])).toBe(false);
  });

  test('a real name ending in -max / -high / -low / -none stays whole for a product that does not suffix', () => {
    for (const name of ['gpt-5-1-codex-max', 'example-model-high', 'example-model-low', 'example-model-none']) {
      cleanup();
      render(<ModelChip name={name} splitEffort={splitsEffortSuffix('codex', [])} />);
      const chip = screen.getByTitle(name);
      expect(chip).toHaveTextContent(new RegExp(`^${name}$`));
      expect(chip.querySelector('.model-chip-effort')).toBeNull();
    }
  });

  test('an Antigravity name splits into name and effort; the full name is the title', () => {
    render(<ModelChip name="gemini-4-hydrogen-high" splitEffort={splitsEffortSuffix('antigravity', [])} />);
    const chip = screen.getByTitle('gemini-4-hydrogen-high');
    expect(chip).toHaveTextContent('gemini-4-hydrogen, effort high');
    expect(chip.querySelector('.model-chip-effort')).toHaveTextContent('high');
  });

  test('an Antigravity session that stated its efforts keeps the name whole', () => {
    render(<ModelChip name="gemini-4-hydrogen-high" splitEffort={splitsEffortSuffix('antigravity', ['high'])} />);
    expect(screen.getByTitle('gemini-4-hydrogen-high')).toHaveTextContent(/^gemini-4-hydrogen-high$/);
  });
});

test('a chip is never split by default', () => {
  render(<ModelChip name="gpt-6-max" />);
  expect(screen.getByTitle('gpt-6-max')).toHaveTextContent(/^gpt-6-max$/);
});

test('board calls only is a quiet marker, not a chip', () => {
  render(<BoardCallsMarker />);
  const marker = screen.getByText('board calls only');
  expect(marker).toHaveClass('model-chip-marker');
  expect(marker).not.toHaveClass('model-chip');
});
