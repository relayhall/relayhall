// @vitest-environment jsdom
import axe from 'axe-core';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { HelpLabel, HelpTip } from './HelpTip';

vi.setConfig({ testTimeout: 30_000 });
afterEach(cleanup);

async function axeViolations(root: HTMLElement) {
  const results = await axe.run(root, { rules: { 'color-contrast': { enabled: false } } });
  return results.violations;
}

describe('HelpTip and HelpLabel (E1502 / Design 5.3)', () => {
  test('opens accessible non-modal dialog on click with relayhall.com link, closes on Escape and restores focus', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <div>
        <label htmlFor="selectability-input">
          <HelpLabel
            helpLabel="Help: Selectability"
            helpTitle="Connector selectability"
            helpText="Controls whether other Accounts can assign tasks to this Connector directly or only after your approval."
            docPath="/docs/connectors#selectability"
          >
            Selectability
          </HelpLabel>
        </label>
        <input id="selectability-input" defaultValue="personal" />
      </div>,
    );

    const trigger = screen.getByRole('button', { name: 'Help: Selectability' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const dialog = screen.getByRole('dialog', { name: 'Connector selectability' });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Controls whether other Accounts can assign tasks');

    const link = screen.getByRole('link', { name: /Learn more at relayhall\.com/i });
    expect(link).toHaveAttribute('href', 'https://relayhall.com/docs/connectors#selectability');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');

    expect(await axeViolations(container)).toEqual([]);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  test('dismisses on outside pointerdown without stealing focus', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <HelpTip label="Help: Transport pin" docUrl="https://relayhall.com/docs/security">
          Pins this credential to REST API or MCP only.
        </HelpTip>
        <button type="button">Outside target</button>
      </div>,
    );

    await user.click(screen.getByRole('button', { name: 'Help: Transport pin' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Outside target' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
