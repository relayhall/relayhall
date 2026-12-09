// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Button } from './Button';

describe('Button secondary active/pressed highlight (22090d76)', () => {
  it('renders semantic aria-expanded and aria-pressed attributes on secondary buttons', () => {
    render(
      <div>
        <Button variant="secondary" size="compact" ariaExpanded={true}>Setup</Button>
        <Button variant="secondary" size="compact" ariaExpanded={false}>Advanced</Button>
        <Button variant="secondary" size="compact" ariaPressed={true}>Filter active</Button>
      </div>,
    );
    expect(screen.getByRole('button', { name: 'Setup' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: 'Advanced' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: 'Filter active' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('defines token-only active/pressed styling in Button.css for aria-expanded and aria-pressed secondary buttons', () => {
    const css = readFileSync('src/components/Button.css', 'utf8');
    expect(css).toContain('.btn-secondary[aria-expanded="true"]');
    expect(css).toContain('.btn-secondary[aria-pressed="true"]');
    expect(css).toContain('var(--accent-soft)');
    expect(css).toContain('var(--border-accent)');
  });
});
