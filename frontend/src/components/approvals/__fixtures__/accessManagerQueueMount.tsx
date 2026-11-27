import React, { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ApprovalsQueue } from '../ApprovalsQueue';
import { StepUpDialog } from '../../access/StepUpDialog';
import type { StepUpRequest } from '../../access/accessShared';
import { usePrincipals } from '../../../hooks/usePrincipals';

/**
 * TEST FIXTURE: THE OLD ACCESS MANAGER QUEUE MOUNT (card 94e78d19, slice
 * ADM-S3; design "One Administration area" v3, section 3.2).
 *
 * The Access manager page is gone and no page mounts the queue's
 * `access-manager` mode any more: the approvals hub lists a superset of it
 * (design F19, K7). The suites that pinned that mode's own behaviour, and the
 * test that compares the hub against it, render it through this fixture,
 * which composes it exactly as the page did: the queue with the page's
 * deep-link parameter, notice and error lines, and its one step-up dialog.
 * It is not imported by the application.
 */
export const AccessManagerQueueMount: React.FC = () => {
  const { principals } = usePrincipals();
  const [searchParams] = useSearchParams();
  const [stepUp, setStepUp] = useState<StepUpRequest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const principalById = useMemo(() => new Map(principals.map((p) => [p.id, p])), [principals]);
  const surface = useCallback((kind: 'notice' | 'error', message: string) => {
    if (kind === 'notice') { setNotice(message); setError(null); }
    else { setError(message); setNotice(null); }
  }, []);
  return (
    <div className="axm-page">
      <h1>Access manager</h1>
      {error && <div className="axm-error" role="alert">{error}</div>}
      {notice && <div className="axm-notice" role="status">{notice}</div>}
      <ApprovalsQueue
        mount="access-manager"
        principalById={principalById}
        deepLinkApprovalId={searchParams.get('approval')}
        requestStepUp={setStepUp}
        surface={surface}
      />
      {stepUp && (
        <StepUpDialog
          action={stepUp.action}
          targetId={stepUp.targetId}
          description={stepUp.description}
          onToken={(token) => { const request = stepUp; setStepUp(null); request.onToken(token); }}
          onCancel={() => { const request = stepUp; setStepUp(null); request.onCancel?.(); }}
        />
      )}
    </div>
  );
};
