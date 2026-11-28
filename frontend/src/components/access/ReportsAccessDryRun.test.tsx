// @vitest-environment jsdom
/**
 * Slice PAK-R1 (Card f2437acd, owner rule E537): Administrator dry-run preview
 * for "Reports follow Projects" on the Access page (`GET /reports/access-dry-run`).
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ReportsAccessDryRun } from './ReportsAccessDryRun';

const authenticatedFetch = vi.fn();
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));

const SAMPLE_DRY_RUN = {
  success: true,
  flagEnabled: false,
  generatedAt: '2026-11-15T12:00:00.000Z',
  summary: {
    totalActiveReports: 12,
    attachedProjectReportsCount: 3,
    unattachedReportsCount: 9,
    projectsWithReportsCount: 1,
    reportsReaderRetainedCount: 9,
    reportsReaderGatedByProjectCount: 3,
    wildcardReportGrantsCount: 1,
    reportAccessProfilesCount: 1,
  },
  reportsReaderImpact: {
    retainedUnprojectedCount: 9,
    excludedProjectedCount: 3,
    excludedReportIds: ['11111111-1111-4111-8111-111111111111'],
    rule: 'Q21 A: reports_reader reads unprojected Reports (project_id IS NULL) only.',
  },
  perProjectImpact: [
    {
      projectId: '22222222-2222-4222-8222-222222222222',
      projectName: 'Harbor Renovation',
      projectVisibility: 'private',
      projectStatus: 'active',
      stewardId: 'group:00000000-0000-4000-8000-000000000091-3b2c-4636-8002-7cd3987d73ef',
      stewardHandle: 'group:ops-readers',
      attachedReportCount: 3,
      attachedReportIds: ['11111111-1111-4111-8111-111111111111'],
      projectReaders: ['alice', 'bob'],
      projectWriters: ['alice'],
    },
  ],
  perReportImpact: [],
  accountImpact: [
    {
      principalId: '33333333-3333-4333-8333-333333333333',
      handle: 'charlie',
      displayName: 'Charlie',
      isAdmin: false,
      attachedReportsReadableOff: 3,
      attachedReportsReadableOn: 0,
      gainedReportIds: [],
      lostReportIds: ['11111111-1111-4111-8111-111111111111'],
    },
  ],
  connectorImpact: [
    {
      principalId: '44444444-4444-4444-8444-444444444444',
      handle: 'archive-sync-connector',
      displayName: 'Archive Sync Connector',
      ownerId: '33333333-3333-4333-8333-333333333333',
      ownerHandle: 'charlie',
      attachedReportsReadableOff: 3,
      attachedReportsReadableOn: 0,
      gainedReportIds: [],
      lostReportIds: ['11111111-1111-4111-8111-111111111111'],
    },
  ],
  wildcardAndProfileHolders: {
    wildcardReportGrants: [
      {
        grantId: '55555555-5555-4555-8555-555555555555',
        granteeType: 'principal',
        granteeId: '44444444-4444-4444-8444-444444444444',
        granteeHandle: 'archive-sync-connector',
        granteeDisplayName: 'Archive Sync Connector',
        granteeKind: 'connector',
        granteeGroupName: null,
        verb: 'read',
        expiresAt: null,
        effect: 'Rule 4: grants read on every Report regardless of Project',
      },
    ],
    reportAccessProfiles: [
      {
        profileId: '66666666-6666-4666-8666-666666666666',
        profileName: 'report-auditor-profile',
        assignedPrincipalCount: 1,
        assignedPrincipals: [
          {
            id: '77777777-7777-4777-8777-777777777777',
            handle: 'auditor',
            kind: 'account',
          },
        ],
        effect: 'Rule 4: profile rule on report bypasses Project read check',
      },
    ],
  },
  attachedProjectReports: [
    {
      reportId: '11111111-1111-4111-8111-111111111111',
      title: 'Renovation Contractor Quote',
      projectId: '22222222-2222-4222-8222-222222222222',
      projectName: 'Harbor Renovation',
      visibility: 'shared',
      origin: 'standalone',
      authorHandle: 'alice',
      accountsWithAccessOff: ['alice', 'charlie'],
      accountsWithAccessOn: ['alice'],
      accountsGainingAccess: [],
      accountsLosingAccess: ['charlie'],
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('ReportsAccessDryRun', () => {
  test('fetches GET /reports/access-dry-run and renders summary, Q21 reports_reader impact, N5 wildcard holders, Projects, and Principals', async () => {
    authenticatedFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => SAMPLE_DRY_RUN,
    });

    render(<ReportsAccessDryRun />);
    fireEvent.click(screen.getByRole('button', { name: 'Run Reports access dry run' }));

    await waitFor(() => {
      expect(screen.getByText(/RELAYHALL_REPORTS_PROJECT_ACCESS=off/)).toBeInTheDocument();
    });

    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    expect(authenticatedFetch.mock.calls[0][0]).toMatch(/\/reports\/access-dry-run$/);
    expect(authenticatedFetch.mock.calls[0][1]).toEqual({ method: 'GET' });

    expect(screen.getByText(/Q21 A: reports_reader reads unprojected Reports/)).toBeInTheDocument();
    expect(screen.getByText('Harbor Renovation')).toBeInTheDocument();
    expect(screen.getByText('Renovation Contractor Quote')).toBeInTheDocument();
    expect(screen.getByText('report-auditor-profile')).toBeInTheDocument();
    expect(screen.getAllByText('archive-sync-connector').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Run Reports access dry run again' })).toBeInTheDocument();
  });

  test('renders board refusal alert without retrying automatically', async () => {
    authenticatedFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        success: false,
        code: 'REPORTS_DRY_RUN_REQUIRES_ADMIN',
        error: 'Only root or an administrator may run the Reports access dry-run preview',
      }),
    });

    render(<ReportsAccessDryRun />);
    fireEvent.click(screen.getByRole('button', { name: 'Run Reports access dry run' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('REPORTS_DRY_RUN_REQUIRES_ADMIN');
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  });
});
