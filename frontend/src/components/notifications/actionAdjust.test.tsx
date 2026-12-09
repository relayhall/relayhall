/*
 * Card e8abb985 OL-3 (Connector option lifecycle, design v0.2 section 5): the
 * Action Center's fifth kind, `adjust`. One item per Connector whose withdrawn
 * options hold Task roles, defaults or Blueprint drafts the person may change.
 * Its row names the Connector, links to that Connector's Affected assignments
 * and says how many holders of each kind need adjustment.
 */
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ActionRow } from './ActionList';
import { ACTION_GROUPS, ACTION_KINDS, actionReason, adjustReason, type ActionItem } from './notifications';

const SID = 'e8ab0000-0000-4000-8000-000000000001';
const item = (detail: Record<string, unknown>, title: string | null = 'Codex Main'): ActionItem => ({
  key: `adjust:${SID}`, kind: 'adjust', reasons: ['needs-adjustment'], since: new Date(Date.now() - 3_600_000).toISOString(),
  object: { type: 'service', id: SID, title }, project: null, href: `/settings/connections?affected=${SID}`, detail, seen: false,
});

afterEach(cleanup);

describe('the adjust kind in the Action Center', () => {
  it('is a known kind with its own group, before Other', () => {
    expect(ACTION_KINDS).toContain('adjust');
    const headings = ACTION_GROUPS.map((group) => group.heading);
    expect(headings.indexOf('Needs adjustment')).toBe(headings.indexOf('Other') - 1);
  });

  it('says how many holders of each kind need adjustment, on which Connector', () => {
    const counts = { task: 4, projectDefault: 1, phaseDefault: 0, blueprintDraft: 2, total: 7 };
    expect(actionReason(item({ counts }))).toBe('4 Task roles, 1 Project default, 2 Blueprint drafts need adjustment on Codex Main');
    expect(adjustReason(item({ counts: { task: 1, total: 1 } }))).toBe('1 Task role needs adjustment on Codex Main');
    expect(adjustReason(item({}, null))).toBe('Assignments need adjustment');
  });

  it('renders as a row naming the Connector and linking to its Affected assignments', () => {
    render(<MemoryRouter><ul><ActionRow item={item({ counts: { task: 3, total: 3 } })} /></ul></MemoryRouter>);
    const link = screen.getByRole('link', { name: 'Codex Main' });
    expect(link).toHaveAttribute('href', `/settings/connections?affected=${SID}`);
    expect(screen.getByText('3 Task roles need adjustment on Codex Main')).toBeInTheDocument();
  });
});
