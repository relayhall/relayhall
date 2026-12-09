import React, { useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { StepUpDialog } from '../access/StepUpDialog';
type StepUpMethod = 'password' | 'sso';
import { authenticatedFetch } from '../../utils/auth';
import type { AccessMapSimulationOverlayState } from './accessMapModel';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

interface AccessMapSimulationApplyDialogProps {
  simulation: AccessMapSimulationOverlayState | null;
  isRootSession: boolean;
  onClose: () => void;
  onApplied: (message: string) => void | Promise<void>;
}

interface PendingStepUpChallenge {
  action: string;
  targetId: string;
  description: string;
  advertisedMethods?: StepUpMethod[];
}

function buildRouteSummary(sim: AccessMapSimulationOverlayState, isRootSession: boolean): {
  title: string;
  routeLabel: string;
  requiresStepUp: boolean;
  stepUpAction?: string;
  stepUpTargetId?: string;
  stepUpDescription?: string;
} {
  const { spec, candidateNode, targetNode } = sim;
  if (spec.changeKind === 'membership') {
    const groupId = spec.groupId ?? '';
    if (spec.tier === 'edit') {
      return {
        title: 'Appoint Group manager',
        routeLabel: `POST /api/groups/${groupId}/managers`,
        requiresStepUp: true,
        stepUpAction: 'group.manager_appoint',
        stepUpTargetId: groupId.toLowerCase(),
        stepUpDescription: `Appoint ${candidateNode.label} as manager of ${targetNode.label}`,
      };
    }
    return {
      title: 'Add Group member',
      routeLabel: `POST /api/groups/${groupId}/members`,
      requiresStepUp: false,
    };
  }
  if (spec.changeKind === 'objectRole' || spec.changeKind === 'phaseRole') {
    const targetType = spec.changeKind === 'phaseRole' ? 'phase' : (spec.objectType ?? 'project');
    const targetId = spec.changeKind === 'phaseRole' ? (spec.phaseId ?? '') : (spec.objectId ?? '');
    const role = spec.role ?? 'user';
    const requiresStepUp = role === 'admin';
    return {
      title: `Grant ${role} access on ${targetType}`,
      routeLabel: `POST /api/object-access/${targetType}/${targetId}/grants`,
      requiresStepUp,
      stepUpAction: requiresStepUp ? 'object_share.admin' : undefined,
      stepUpTargetId: requiresStepUp ? `${targetType}:${targetId}` : undefined,
      stepUpDescription: requiresStepUp
        ? `Grant ${role} role to ${candidateNode.label} on ${targetNode.label}`
        : undefined,
    };
  }
  if (spec.changeKind === 'grant') {
    const groupId = spec.groupId || spec.granteeId || '';
    const isStewardRoute = spec.granteeType === 'group'
      && ['project', 'skill', 'service', 'tool'].includes(spec.resourceType ?? '')
      && Boolean(spec.resourceId)
      && !isRootSession;
    if (isStewardRoute) {
      return {
        title: `Share ${spec.resourceType} with Group`,
        routeLabel: `POST /api/groups/${groupId}/grants`,
        requiresStepUp: true,
        stepUpAction: 'group.steward_grant',
        stepUpTargetId: groupId.toLowerCase(),
        stepUpDescription: `Share ${targetNode.label} (${spec.verb ?? 'read'}) with ${candidateNode.label}`,
      };
    }
    return {
      title: 'Create explicit grant',
      routeLabel: 'POST /api/grants',
      requiresStepUp: false,
    };
  }
  const area = spec.area ?? 'tasks';
  return {
    title: `Include in ${area} tool area audience`,
    routeLabel: `PUT /api/tools/areas/${area}/audience`,
    requiresStepUp: true,
    stepUpAction: 'tool.area.audience',
    stepUpTargetId: area,
    stepUpDescription: `Allow ${candidateNode.label} in ${area} built-in tools`,
  };
}

export const AccessMapSimulationApplyDialog: React.FC<AccessMapSimulationApplyDialogProps> = ({
  simulation,
  isRootSession,
  onClose,
  onApplied,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUpChallenge, setStepUpChallenge] = useState<PendingStepUpChallenge | null>(null);

  if (!simulation) return null;

  const summary = buildRouteSummary(simulation, isRootSession);
  const { spec } = simulation;

  const executeRealWrite = async (stepUpToken?: string) => {
    setSubmitting(true);
    setError(null);
    try {
      let res: Response;
      if (spec.changeKind === 'membership') {
        const groupId = spec.groupId ?? '';
        if (spec.tier === 'edit') {
          res = await authenticatedFetch(`${API}/groups/${encodeURIComponent(groupId)}/managers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountPrincipalId: spec.candidateId, stepUpToken }),
          });
        } else {
          res = await authenticatedFetch(`${API}/groups/${encodeURIComponent(groupId)}/members`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountPrincipalId: spec.candidateId }),
          });
        }
      } else if (spec.changeKind === 'objectRole' || spec.changeKind === 'phaseRole') {
        const targetType = spec.changeKind === 'phaseRole' ? 'phase' : (spec.objectType ?? 'project');
        const targetId = spec.changeKind === 'phaseRole' ? (spec.phaseId ?? '') : (spec.objectId ?? '');
        res = await authenticatedFetch(
          `${API}/object-access/${encodeURIComponent(targetType)}/${encodeURIComponent(targetId)}/grants`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              upserts: [{
                subjectType: spec.subjectType ?? 'account',
                subjectId: spec.subjectId,
                role: spec.role ?? 'user',
              }],
              ...(stepUpToken ? { stepUpToken } : {}),
            }),
          },
        );
      } else if (spec.changeKind === 'grant') {
        const groupId = spec.groupId || spec.granteeId || '';
        const isStewardRoute = spec.granteeType === 'group'
          && ['project', 'skill', 'service', 'tool'].includes(spec.resourceType ?? '')
          && Boolean(spec.resourceId)
          && !isRootSession;
        if (isStewardRoute) {
          res = await authenticatedFetch(`${API}/groups/${encodeURIComponent(groupId)}/grants`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              resourceType: spec.resourceType,
              resourceId: spec.resourceId,
              verb: spec.verb,
              stepUpToken,
            }),
          });
        } else {
          res = await authenticatedFetch(`${API}/grants`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              granteeType: spec.granteeType ?? 'principal',
              granteeId: spec.granteeType === 'group' ? groupId : spec.candidateId,
              resourceType: spec.resourceType,
              ...(spec.resourceId ? { resourceId: spec.resourceId } : {}),
              verb: spec.verb,
            }),
          });
        }
      } else {
        const area = spec.area ?? 'tasks';
        const areasRes = await authenticatedFetch(`${API}/tools/areas`);
        const areasData = (await areasRes.json().catch(() => null)) as {
          areas?: Array<{ area: string; members?: Array<{ subjectType: 'account' | 'group'; subjectId: string }> }>;
        } | null;
        const current = areasData?.areas?.find((a) => a.area === area);
        const existingMembers = (current?.members ?? []).map((m) => ({
          subjectType: m.subjectType,
          subjectId: m.subjectId,
        }));
        const nextType: 'account' | 'group' = spec.subjectType ?? 'account';
        const nextId = spec.subjectId ?? spec.candidateId ?? '';
        const merged = existingMembers.some(
          (m) => m.subjectType === nextType && m.subjectId.toLowerCase() === nextId.toLowerCase(),
        )
          ? existingMembers
          : [...existingMembers, { subjectType: nextType, subjectId: nextId }];
        res = await authenticatedFetch(`${API}/tools/areas/${encodeURIComponent(area)}/audience`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audienceMode: 'restricted',
            members: merged,
            stepUpToken,
          }),
        });
      }

      const payload = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
        error?: string;
        challenge?: { action?: string; targetId?: string; methods?: StepUpMethod[] };
      } | null;

      if (!res.ok) {
        if (res.status === 403 && payload?.code === 'STEP_UP_REQUIRED' && payload.challenge?.action && payload.challenge?.targetId) {
          setStepUpChallenge({
            action: payload.challenge.action,
            targetId: payload.challenge.targetId,
            description: summary.title,
            advertisedMethods: payload.challenge.methods,
          });
          return;
        }
        setError(payload?.message || payload?.error || `Apply failed (${res.status})`);
        return;
      }

      await onApplied(`Applied: ${summary.title}`);
    } catch {
      setError('Failed to reach the write route');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirm = () => {
    if (summary.requiresStepUp && summary.stepUpAction && summary.stepUpTargetId) {
      setStepUpChallenge({
        action: summary.stepUpAction,
        targetId: summary.stepUpTargetId,
        description: summary.stepUpDescription ?? summary.title,
      });
      return;
    }
    void executeRealWrite();
  };

  return (
    <>
      <div className="access-map-modal-backdrop" role="presentation" onClick={() => { if (!submitting && !stepUpChallenge) onClose(); }}>
        <div
          className="access-map-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="access-map-apply-title"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="access-map-modal-header">
            <h2 id="access-map-apply-title">{summary.title}</h2>
            <IconButton icon={<X size={20} />} ariaLabel="Close apply dialog" onClick={onClose} disabled={submitting} />
          </div>
          <p>
            You are about to hand off this simulated change to the real write route:{' '}
            <code>{summary.routeLabel}</code>.
          </p>
          <p>
            <strong>Subject:</strong> {simulation.candidateNode.label} → <strong>Target:</strong> {simulation.targetNode.label}
          </p>
          {summary.requiresStepUp && (
            <p className="access-map-sim-apply-note">
              <ShieldCheck size={16} aria-hidden="true" /> This action requires single-use step-up confirmation.
            </p>
          )}
          {error && <p role="alert" className="admin-page-error">{error}</p>}
          <div className="access-map-modal-actions">
            <Button type="button" disabled={submitting} onClick={handleConfirm}>
              {submitting ? 'Applying…' : summary.requiresStepUp ? 'Confirm with step-up' : 'Confirm & apply'}
            </Button>
            <Button type="button" variant="secondary" disabled={submitting} onClick={onClose}>
              Cancel
            </Button>
          </div>
        </div>
      </div>

      {stepUpChallenge && (
        <StepUpDialog
          action={stepUpChallenge.action}
          targetId={stepUpChallenge.targetId}
          description={stepUpChallenge.description}
          advertisedMethods={stepUpChallenge.advertisedMethods}
          onToken={(token) => {
            setStepUpChallenge(null);
            void executeRealWrite(token);
          }}
          onCancel={() => setStepUpChallenge(null)}
        />
      )}
    </>
  );
};
