// @vitest-environment jsdom
/**
 * The shared request row parts (cards aa3f2a58 / 86bdd138, slice S2): the state
 * chip keeps the Approvals markup for every stored state and says "awaiting
 * collect" only for an approved row whose collect is still open; the collect
 * clock reads the server's collect facts; the deciders line names a role.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';

afterEach(cleanup);
import { CollectClock, DecidersLine, RequestRow, RequestStateChip, awaitingCollect } from './RequestRow';
import type { MyRequestItem } from './myRequests';

// The stored states, read from the type the list carries (approvals.ts ApprovalStatus).
const STATES = ['pending', 'approved', 'denied', 'collected', 'lapsed', 'fulfilled'] as const;
const NOW = Date.parse('2026-12-05T12:00:00Z');
const HOUR = 3600000;
const iso = (offset: number) => new Date(NOW + offset).toISOString();

describe('RequestStateChip', () => {
  test.each(STATES)('%s keeps the Approvals markup: axm-status axm-status--<state>, the state as its text', (state) => {
    const { container } = render(<RequestStateChip status={state} />);
    const chip = container.firstElementChild!;
    expect(chip.tagName).toBe('SPAN');
    expect(chip.className).toBe(`axm-status axm-status--${state}`);
    expect(chip.textContent).toBe(state);
  });

  test('an approved row still awaiting collect says so; awaiting-collect never relabels another state', () => {
    const { container, rerender } = render(<RequestStateChip status="approved" awaitingCollect />);
    expect(container.firstElementChild!.textContent).toBe('approved · awaiting collect');
    expect(container.firstElementChild!.className).toBe('axm-status axm-status--approved');
    for (const state of STATES.filter((value) => value !== 'approved')) {
      rerender(<RequestStateChip status={state} awaitingCollect />);
      expect(container.firstElementChild!.textContent).toBe(state);
    }
  });

  test('awaitingCollect: approved, collect required, not collected, window open', () => {
    expect(awaitingCollect('approved', { required: true, expiresAt: iso(HOUR), collectedAt: null }, NOW)).toBe(true);
    expect(awaitingCollect('approved', { required: true, expiresAt: null, collectedAt: null }, NOW)).toBe(true);
    expect(awaitingCollect('approved', { required: true, expiresAt: iso(-HOUR), collectedAt: null }, NOW)).toBe(false);
    expect(awaitingCollect('approved', { required: true, expiresAt: iso(HOUR), collectedAt: iso(-HOUR) }, NOW)).toBe(false);
    expect(awaitingCollect('approved', { required: false, expiresAt: null, collectedAt: null }, NOW)).toBe(false);
    expect(awaitingCollect('approved', null, NOW)).toBe(false);
    expect(awaitingCollect('pending', { required: true, expiresAt: iso(HOUR), collectedAt: null }, NOW)).toBe(false);
  });
});

describe('CollectClock', () => {
  test('"Collect by" while the approved window is open', () => {
    render(<CollectClock status="approved" collect={{ required: true, expiresAt: iso(20 * HOUR), collectedAt: null }} now={NOW} />);
    expect(screen.getByText(/^Collect by/)).toBeInTheDocument();
    expect(screen.getByText(/^Collect by/).querySelector('time')).toHaveAttribute('dateTime', iso(20 * HOUR));
  });

  test('"Collected" once collected, whatever the window', () => {
    render(<CollectClock status="collected" collect={{ required: true, expiresAt: iso(-HOUR), collectedAt: iso(-2 * HOUR) }} now={NOW} />);
    expect(screen.getByText(/^Collected/).querySelector('time')).toHaveAttribute('dateTime', iso(-2 * HOUR));
  });

  test('a closed window reads as not collected, on an approved or a lapsed row', () => {
    const { rerender } = render(<CollectClock status="approved" collect={{ required: true, expiresAt: iso(-HOUR), collectedAt: null }} now={NOW} />);
    expect(screen.getByText(/^Not collected; the window closed/)).toBeInTheDocument();
    rerender(<CollectClock status="lapsed" collect={{ required: true, expiresAt: iso(-HOUR), collectedAt: null }} now={NOW} />);
    expect(screen.getByText(/^Not collected; the window closed/)).toBeInTheDocument();
  });

  test('nothing for a kind that is not collected', () => {
    const { container, rerender } = render(<CollectClock status="approved" collect={null} now={NOW} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<CollectClock status="approved" collect={{ required: false, expiresAt: null, collectedAt: null }} now={NOW} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('DecidersLine', () => {
  test('names the rule, and while pending whether this session may decide', () => {
    const { rerender } = render(<DecidersLine rule="An administrator, with step-up." status="pending" decidableByYou />);
    expect(screen.getByText(/Decided by: An administrator, with step-up\./)).toBeInTheDocument();
    expect(screen.getByText('You can decide this')).toBeInTheDocument();
    rerender(<DecidersLine rule="An administrator, with step-up." status="pending" decidableByYou={false} />);
    expect(screen.getByText('Waiting on someone else')).toBeInTheDocument();
    rerender(<DecidersLine rule="An administrator, with step-up." status="denied" decidableByYou={false} />);
    expect(screen.queryByText('Waiting on someone else')).not.toBeInTheDocument();
  });
});

describe('RequestRow (requester mode)', () => {
  const base: MyRequestItem = {
    id: 'r1', kind: 'grant', targetType: null, summary: 'Read access to the project "Billing"',
    filedBy: { principalId: 'p-agent', handle: 'rr-agent', layer: 'agent', viaConnector: { principalId: 'p-rr', handle: 'review-runner' } },
    forWhom: { principalId: 'p-agent', handle: 'rr-agent' }, status: 'lapsed', statusReason: 'CREDENTIAL_ROTATED', reason: null,
    requestedAt: iso(-HOUR), lapsesAt: null, decidedAt: null, deciders: { rule: 'The project owner.' }, decidableByYou: false,
    needsSomeoneElse: false, collect: null, refs: { task: null, phase: null, project: null }, fieldDiff: [], withdrawable: false, openIn: null,
  };

  test('an Agent filing names its layer and its Connector; a lapse code reads in words and as itself', () => {
    render(<ul><RequestRow item={base} mode="requester" now={NOW} /></ul>);
    expect(screen.getByText('Agent')).toBeInTheDocument();
    expect(screen.getByText(/via review-runner/)).toBeInTheDocument();
    expect(screen.getByText('for rr-agent')).toBeInTheDocument();
    expect(screen.getByText(/the credential that filed it is no longer live/)).toBeInTheDocument();
    expect(screen.getByText('CREDENTIAL_ROTATED')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  test('a pending row shows when it lapses; a decided one does not', () => {
    const { rerender } = render(<ul><RequestRow item={{ ...base, status: 'pending', statusReason: null, lapsesAt: iso(5 * HOUR) }} mode="requester" now={NOW} /></ul>);
    expect(screen.getByText(/^Lapses/)).toBeInTheDocument();
    rerender(<ul><RequestRow item={{ ...base, status: 'denied', statusReason: 'Too wide.', lapsesAt: iso(5 * HOUR) }} mode="requester" now={NOW} /></ul>);
    expect(screen.queryByText(/^Lapses/)).not.toBeInTheDocument();
    expect(screen.getByText('Denied: Too wide.')).toBeInTheDocument();
  });
});
