import React, { useCallback, useState } from 'react';
import { FileKey2 } from 'lucide-react';
import { RequestStatus } from '../components/RequestStatus';
import { useMyPrincipal, usePrincipals } from '../hooks/usePrincipals';
import { adminAudienceFrom } from '../config/adminNavigation';
import { InventoryPanel, RemediationQueues } from './AccessManagerPage';
import './AdministrationPages.css';

/**
 * ACCESS REVIEW (card 94e78d19, slice ADM-S3; design "One Administration area"
 * v3, ratified E988, sections 3.1 and 3.2).
 *
 * The two root-only panels of the old Access manager, moved unchanged: the
 * granted-access inventory (who holds what, and from which source) and the
 * remediation queues with the directory staleness alarms. The Access manager
 * mounted both for a root session only (`isRoot`: root scope, or role admin or
 * orchestrator when the board did not answer scopes), and so does this page:
 * its entry gate is the same root predicate, and each panel keeps its own
 * mount behind it (design 5.1 rule 7), so the page guard is never the only
 * gate. The routes behind them keep their own root ceilings.
 *
 * A FAILED identity read (429, 502/503, a network error) is not a refusal:
 * the page says so and offers Retry, and mounts no panel meanwhile (the
 * beta.170 F1 class, review l29 R2 N2; joined at the beta.171 train).
 */
export const AccessReviewPage: React.FC = () => {
  const { me, scopes, settingsSurfaces, loading, failed, reload } = useMyPrincipal();
  const { principals } = usePrincipals();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const surface = useCallback((kind: 'notice' | 'error', message: string) => {
    if (kind === 'notice') { setNotice(message); setError(null); }
    else { setError(message); setNotice(null); }
  }, []);
  const rootSession = !loading && !failed && adminAudienceFrom({ me, scopes, settingsSurfaces }, false).canManage;

  if (!loading && failed) {
    return <RequestStatus loading={false} label="Checking authority…" error="Access review could not be loaded. Please try again." onRetry={reload} />;
  }

  return (
    <div className="admin-page">
      <header className="admin-page-header">
        <FileKey2 aria-hidden="true" />
        <h1>Access review</h1>
      </header>
      <p className="admin-page-intro">
        Who holds what and from which source, and the queues of identities that need a decision: legacy identities
        and the people a directory no longer lists.
      </p>
      {notice && <div className="admin-page-notice" role="status">{notice}</div>}
      {error && <div className="admin-page-error" role="alert">{error}</div>}
      {rootSession && <InventoryPanel principals={principals} surface={surface} />}
      {rootSession && <RemediationQueues surface={surface} />}
    </div>
  );
};

export default AccessReviewPage;
