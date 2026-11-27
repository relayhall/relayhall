// @vitest-environment jsdom
/**
 * THE F1 CLASS, PAGE BY PAGE (review l29 R1 B1, sweep).
 *
 * Each page below gates itself on its own `useMyPrincipal` read and, before
 * this sweep, turned a FAILED read (429, 502/503, a network error) into its
 * refusal sentence ("needs a resolved identity", "available only to ...",
 * "needs Skill write access"), with no way to ask again. It now says the read
 * failed and offers Retry, showing nothing else; a resolved read without the
 * authority still gets the refusal.
 *
 * The CONTROL is the second case of each row: the same page with the flag
 * not set (as the page read it before) shows the refusal. A page that ignored
 * the flag would show that refusal in the first case too.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApprovalsPage } from './ApprovalsPage';
import { NotificationsPage } from './NotificationsPage';
import { AgentsAndWarrantsPage } from './AccessManagerPage';
import { AccessReviewPage } from './AccessReviewPage';
import { GrantsPage } from './GrantsPage';
import { AppearancePage } from './AppearancePage';
import { SkillCreatePage } from './SkillCreatePage';
import { SkillDraftPage } from './skill/SkillDraftPage';
import type { Skill } from '../types/skill';

const identity = { failed: true, reload: vi.fn() };
vi.mock('../hooks/usePrincipals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hooks/usePrincipals')>()),
  useMyPrincipal: () => ({
    me: null, scopes: undefined, delegableScopes: undefined, settingsSurfaces: undefined,
    loading: false, failed: identity.failed, retryAfterMs: null, reload: identity.reload,
  }),
  usePrincipals: () => ({
    principals: [], total: 0, byId: new Map(), byHandle: new Map(),
    loading: false, unavailable: false, failed: false, reload: () => {},
  }),
}));
vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { displayName: 'RelayHall', features: { auditLog: true, skills: true } } }),
}));
// Every other read the pages make fails: only the identity gate is under test.
vi.mock('../utils/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/auth')>()),
  authenticatedFetch: () => Promise.reject(new TypeError('Failed to fetch')),
}));

afterEach(() => { cleanup(); identity.failed = true; identity.reload.mockReset(); });

const SKILL = { id: 's-1', name: 'terraform-review', current_version: null } as unknown as Skill;

const PAGES: ReadonlyArray<[string, () => React.ReactElement, RegExp, RegExp]> = [
  ['Approvals (/approvals)', () => <ApprovalsPage />, /Approvals could not be loaded/, /needs a resolved identity/],
  ['Action Center (/action-center)', () => <NotificationsPage />, /The Action Center could not be loaded/, /needs a resolved identity/],
  ['Agents and warrants (/settings/agents)', () => <AgentsAndWarrantsPage />, /Agents and warrants could not be loaded/, /needs a resolved identity/],
  ['Access grants (/admin/access)', () => <GrantsPage />, /Access grants could not be loaded/, /available only to authorised human administrators/],
  ['Appearance (/admin/appearance)', () => <AppearancePage />, /Appearance could not be loaded/, /can manage Appearance/],
  ['New Skill (/skills/new)', () => <SkillCreatePage />, /Your access could not be checked/, /Drafting a Skill needs Skill write access/],
  ['New draft (/skills/<id>/draft)', () => <SkillDraftPage skill={SKILL} onSaved={() => {}} onCancel={() => {}} />,
    /Your access could not be checked/, /Drafting a Skill needs Skill write access/],
];

describe('a failed identity read is a retry, not a refusal', () => {
  test.each(PAGES)('%s', (_name, page, failure, refusal) => {
    identity.failed = true;
    render(<MemoryRouter>{page()}</MemoryRouter>);
    expect(screen.getByRole('alert')).toHaveTextContent(failure);
    expect(screen.queryByText(refusal)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(identity.reload).toHaveBeenCalledTimes(1);
  });
});

describe('control: the same page with the flag not set refuses, as before', () => {
  test.each(PAGES)('%s', async (_name, page, failure, refusal) => {
    identity.failed = false;
    render(<MemoryRouter>{page()}</MemoryRouter>);
    // Appearance refuses once its own read has settled.
    expect(await screen.findByText(refusal)).toBeInTheDocument();
    expect(screen.queryByText(failure)).not.toBeInTheDocument();
  });
});

/**
 * ACCESS REVIEW (slice ADM-S3, joined with the F1 class at the beta.171 train;
 * review l29 R2 N2). The page refuses nothing in words: below root it simply
 * mounts no panel. So its control is that, with the flag not set, the page is
 * drawn (its heading) and says nothing about a failure.
 */
describe('Access review (/admin/access-review): a failed identity read is a retry', () => {
  test('failed: the failure and Retry, no heading and no panel', () => {
    identity.failed = true;
    render(<MemoryRouter><AccessReviewPage /></MemoryRouter>);
    expect(screen.getByRole('alert')).toHaveTextContent(/Access review could not be loaded/);
    expect(screen.queryByRole('heading', { name: 'Access review' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(identity.reload).toHaveBeenCalledTimes(1);
  });

  test('control: the flag not set draws the page and no failure', () => {
    identity.failed = false;
    render(<MemoryRouter><AccessReviewPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'Access review' })).toBeInTheDocument();
    expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
  });
});
