import React, { useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

interface ReportsReaderImpact {
  retainedUnprojectedCount: number;
  excludedProjectedCount: number;
  excludedReportIds: string[];
  rule: string;
}

interface PerProjectImpactRow {
  projectId: string;
  projectName: string;
  projectVisibility: string;
  projectStatus: string;
  stewardId: string | null;
  stewardHandle: string | null;
  attachedReportCount: number;
  attachedReportIds: string[];
  projectReaders: string[];
  projectWriters: string[];
}

interface PrincipalImpactRow {
  principalId: string;
  handle: string;
  displayName: string | null;
  isAdmin?: boolean;
  ownerId?: string | null;
  ownerHandle?: string | null;
  attachedReportsReadableOff: number;
  attachedReportsReadableOn: number;
  gainedReportIds: string[];
  lostReportIds: string[];
}

interface WildcardReportGrantRow {
  grantId: string;
  granteeType: 'principal' | 'group';
  granteeId: string;
  granteeHandle: string | null;
  granteeDisplayName: string | null;
  granteeKind: string | null;
  granteeGroupName: string | null;
  verb: string;
  expiresAt: string | null;
  effect: string;
}

interface ReportAccessProfileRow {
  profileId: string;
  profileName: string;
  assignedPrincipalCount: number;
  assignedPrincipals: Array<{ id: string; handle: string; kind: string }>;
  effect: string;
}

interface AttachedProjectReportRow {
  reportId: string;
  title: string;
  projectId: string;
  projectName: string | null;
  visibility: string;
  origin: string;
  authorHandle: string | null;
  accountsWithAccessOff: string[];
  accountsWithAccessOn: string[];
  accountsGainingAccess: string[];
  accountsLosingAccess: string[];
}

export interface ReportsAccessDryRunEnvelope {
  success: boolean;
  flagEnabled: boolean;
  generatedAt: string;
  summary: {
    totalActiveReports: number;
    attachedProjectReportsCount: number;
    unattachedReportsCount: number;
    projectsWithReportsCount: number;
    reportsReaderRetainedCount: number;
    reportsReaderGatedByProjectCount: number;
    wildcardReportGrantsCount: number;
    reportAccessProfilesCount: number;
  };
  reportsReaderImpact: ReportsReaderImpact;
  perProjectImpact: PerProjectImpactRow[];
  perReportImpact: AttachedProjectReportRow[];
  accountImpact: PrincipalImpactRow[];
  connectorImpact: PrincipalImpactRow[];
  wildcardAndProfileHolders: {
    wildcardReportGrants: WildcardReportGrantRow[];
    reportAccessProfiles: ReportAccessProfileRow[];
  };
  attachedProjectReports: AttachedProjectReportRow[];
}

async function readJson(response: Response): Promise<any> {
  return response.json().catch(() => ({}));
}

function failure(data: any, fallback: string): string {
  return `${data?.code ? `${data.code}: ` : ''}${data?.message || data?.error || fallback}`;
}

/**
 * Slice PAK-R1 (Card f2437acd, owner rule E537): Administrator dry-run preview
 * for "Reports follow Projects" (`GET /reports/access-dry-run`). Shows how
 * enabling `RELAYHALL_REPORTS_PROJECT_ACCESS` changes Report read access across
 * `reports_reader` (`Q21 A`), Projects, Accounts, Connectors, and N5 wildcard
 * `report` grants & access profiles. Writes nothing.
 */
export const ReportsAccessDryRun: React.FC = () => {
  const [phase, setPhase] = useState<'idle' | 'loading' | 'loaded'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ReportsAccessDryRunEnvelope | null>(null);

  const runPreview = async () => {
    setPhase('loading');
    setError(null);
    try {
      const response = await authenticatedFetch(`${API_BASE}/reports/access-dry-run`, {
        method: 'GET',
      });
      const data = await readJson(response);
      if (!response.ok || !data?.success) {
        throw new Error(failure(data, 'Could not load the Reports access dry-run preview'));
      }
      setReport(data as ReportsAccessDryRunEnvelope);
      setPhase('loaded');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the Reports access dry-run preview');
      setPhase('idle');
    }
  };

  const wildcardGrants = report?.wildcardAndProfileHolders?.wildcardReportGrants ?? [];
  const accessProfiles = report?.wildcardAndProfileHolders?.reportAccessProfiles ?? [];
  const changedAccounts = (report?.accountImpact ?? []).filter(
    (row) => row.gainedReportIds.length > 0 || row.lostReportIds.length > 0,
  );
  const changedConnectors = (report?.connectorImpact ?? []).filter(
    (row) => row.gainedReportIds.length > 0 || row.lostReportIds.length > 0,
  );

  return (
    <section className="grants-cleanup" aria-labelledby="reports-access-dry-run-heading">
      <h3 id="reports-access-dry-run-heading">Preview Reports follow Projects (PAK-R1 dry run)</h3>
      <p className="grants-intro">
        Compares current Report read access (<code>RELAYHALL_REPORTS_PROJECT_ACCESS=off</code>) against Project-scoped
        Report read access (<code>RELAYHALL_REPORTS_PROJECT_ACCESS=on</code>), including <code>reports_reader</code>{' '}
        narrowing to unprojected Reports (<code>project_id IS NULL</code>) and N5 Rule-4 wildcard <code>report</code>{' '}
        grants and access profiles. Writes nothing.
      </p>
      {error && (
        <div className="grants-error" role="alert">
          {error}
        </div>
      )}
      <div className="grants-cleanup-actions">
        <Button
          type="button"
          variant="secondary"
          icon={
            phase === 'loading' ? (
              <Loader2 size={16} className="grants-spin" aria-hidden="true" />
            ) : (
              <FileText size={16} aria-hidden="true" />
            )
          }
          disabled={phase === 'loading'}
          onClick={() => {
            void runPreview();
          }}
        >
          {phase === 'loading'
            ? 'Checking Report access…'
            : report
              ? 'Run Reports access dry run again'
              : 'Run Reports access dry run'}
        </Button>
      </div>
      {report && (
        <div className="grants-cleanup-result" aria-live="polite">
          <h4>
            Runtime flag:{' '}
            <code>
              RELAYHALL_REPORTS_PROJECT_ACCESS={report.flagEnabled ? 'on' : 'off'}
            </code>
          </h4>
          <dl className="grants-cleanup-counts">
            <div>
              <dt>Active Reports</dt>
              <dd>{report.summary.totalActiveReports}</dd>
            </div>
            <div>
              <dt>Attached to a Project</dt>
              <dd>{report.summary.attachedProjectReportsCount}</dd>
            </div>
            <div>
              <dt>Unattached (project_id IS NULL)</dt>
              <dd>{report.summary.unattachedReportsCount}</dd>
            </div>
            <div>
              <dt>Projects with Reports</dt>
              <dd>{report.summary.projectsWithReportsCount}</dd>
            </div>
            <div>
              <dt>reports_reader retained (unprojected)</dt>
              <dd>{report.reportsReaderImpact.retainedUnprojectedCount}</dd>
            </div>
            <div>
              <dt>reports_reader gated by Project</dt>
              <dd>{report.reportsReaderImpact.excludedProjectedCount}</dd>
            </div>
            <div>
              <dt>N5 wildcard report grants</dt>
              <dd>{report.summary.wildcardReportGrantsCount}</dd>
            </div>
            <div>
              <dt>N5 report access profiles</dt>
              <dd>{report.summary.reportAccessProfilesCount}</dd>
            </div>
          </dl>

          <p className="grants-list-summary">{report.reportsReaderImpact.rule}</p>

          {(wildcardGrants.length > 0 || accessProfiles.length > 0) && (
            <>
              <h4>N5 Rule-4 wildcard report grants and access profiles</h4>
              <ul className="grants-cleanup-sample" aria-label="Wildcard report grants and access profiles">
                {wildcardGrants.map((grant) => (
                  <li key={grant.grantId}>
                    <code>{grant.granteeHandle || grant.granteeGroupName || grant.granteeId}</code>{' '}
                    {`${grant.verb} · report · *`}
                    <small>{grant.effect}</small>
                  </li>
                ))}
                {accessProfiles.map((profile) => (
                  <li key={profile.profileId}>
                    <code>{profile.profileName}</code>{' '}
                    {`(${profile.assignedPrincipalCount} holder${profile.assignedPrincipalCount === 1 ? '' : 's'})`}
                    <small>{profile.effect}</small>
                  </li>
                ))}
              </ul>
            </>
          )}

          {report.perProjectImpact.length > 0 && (
            <>
              <h4>Projects with attached Reports</h4>
              <ul className="grants-cleanup-sample" aria-label="Projects with attached Reports">
                {report.perProjectImpact.map((proj) => (
                  <li key={proj.projectId}>
                    <strong>{proj.projectName}</strong>{' '}
                    <code>{`${proj.projectVisibility} · ${proj.projectStatus}`}</code>{' '}
                    {`(${proj.attachedReportCount} Report${proj.attachedReportCount === 1 ? '' : 's'})`}
                    <small>
                      {`Readers: ${proj.projectReaders.join(', ') || 'none'} · Writers (Q14 A): ${proj.projectWriters.join(', ') || 'none'}`}
                    </small>
                  </li>
                ))}
              </ul>
            </>
          )}

          {(changedAccounts.length > 0 || changedConnectors.length > 0) && (
            <>
              <h4>Principals whose Project-attached Report access changes</h4>
              <ul className="grants-cleanup-sample" aria-label="Principals with changed Report access">
                {changedAccounts.map((acct) => (
                  <li key={acct.principalId}>
                    <code>{acct.handle}</code> (account): {acct.attachedReportsReadableOff} →{' '}
                    {acct.attachedReportsReadableOn} attached Reports
                    <small>{`+${acct.gainedReportIds.length} gained / -${acct.lostReportIds.length} lost`}</small>
                  </li>
                ))}
                {changedConnectors.map((conn) => (
                  <li key={conn.principalId}>
                    <code>{conn.handle}</code> (connector): {conn.attachedReportsReadableOff} →{' '}
                    {conn.attachedReportsReadableOn} attached Reports
                    <small>{`+${conn.gainedReportIds.length} gained / -${conn.lostReportIds.length} lost`}</small>
                  </li>
                ))}
              </ul>
            </>
          )}

          {report.attachedProjectReports.length > 0 && (
            <>
              <h4>Attached Project Reports</h4>
              <ul className="grants-cleanup-sample" aria-label="Attached Project Reports">
                {report.attachedProjectReports.map((rep) => (
                  <li key={rep.reportId}>
                    <code>{rep.reportId.slice(0, 8)}</code> <strong>{rep.title}</strong> →{' '}
                    {rep.projectName ?? rep.projectId}
                    <small>
                      {`Losing access when ON: ${rep.accountsLosingAccess.join(', ') || 'none'}`}
                    </small>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
};
