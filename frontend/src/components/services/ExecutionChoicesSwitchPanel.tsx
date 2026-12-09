import React, { useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { Button } from '../Button';
import { HelpTip } from '../ui/HelpTip';
import { StepUpDialog } from '../access/StepUpDialog';
import { PagedDisclosureList } from './PagedDisclosureList';
import './ConnectorSelectabilitySwitchPanel.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export interface ExecutionChoicesAuditSampleItem {
  id: string;
  occurredAt: string;
  resourceType: string;
  resourceId: string | null;
  reason: string;
  role: string | null;
  field: string | null;
  serviceId: string | null;
}

export interface ExecutionChoicesPreflightFindingItem {
  targetType: 'task' | 'project_default' | 'phase_default' | 'blueprint';
  targetId: string;
  targetTitle: string;
  targetStatus: string | null;
  taskKey: string | null;
  role: 'implementer' | 'shepherd' | 'verifier';
  serviceId: string;
  serviceSlug: string;
  serviceName: string;
  classes: string[];
  findings: Array<{
    class: string;
    address: string;
    legacyLabel: string;
    field: string | null;
    heldValue?: string;
  }>;
}

export interface ExecutionChoicesPreflightData {
  executionChoicesEnforced: boolean;
  windowDays: number;
  counts: {
    wouldRefuseAuditCount: number;
    wouldRefuseByReason: Record<string, number>;
    affectedOpenTaskCount: number;
    affectedDefaultCount: number;
    affectedBlueprintCount: number;
    totalAffectedHolders: number;
  };
  recentWouldRefuseSamples: ExecutionChoicesAuditSampleItem[];
  affectedOpenTasks: ExecutionChoicesPreflightFindingItem[];
  affectedDefaults: ExecutionChoicesPreflightFindingItem[];
  affectedBlueprints: ExecutionChoicesPreflightFindingItem[];
}

export const ExecutionChoicesSwitchPanel: React.FC = () => {
  const { me, scopes } = useMyPrincipal();
  const [enforced, setEnforced] = useState<boolean | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [updatedByPrincipalId, setUpdatedByPrincipalId] = useState<string | null>(null);
  const [preflight, setPreflight] = useState<ExecutionChoicesPreflightData | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingEnforce, setPendingEnforce] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const adminAllowed = Boolean(
    me?.role === 'admin' || (Array.isArray(scopes) && scopes.includes('root')),
  );

  const loadState = useCallback(async () => {
    try {
      const settingsRes = await authenticatedFetch(`${API_BASE}/services/execution-choices/settings`);
      if (settingsRes?.ok) {
        const data = await settingsRes.json().catch(() => ({}));
        if (typeof data.executionChoicesEnforced === 'boolean') {
          setEnforced(data.executionChoicesEnforced);
          setUpdatedAt(typeof data.updatedAt === 'string' ? data.updatedAt : null);
          setUpdatedByPrincipalId(
            typeof data.updatedByPrincipalId === 'string' ? data.updatedByPrincipalId : null,
          );
        }
      }
      if (!adminAllowed) {
        setPreflight(null);
        return;
      }
      try {
        const preflightRes = await authenticatedFetch(`${API_BASE}/services/execution-choices/settings/preflight`);
        if (preflightRes?.ok) {
          const pData = await preflightRes.json().catch(() => null);
          if (pData && pData.counts) {
            setPreflight(pData as ExecutionChoicesPreflightData);
          }
        } else if (preflightRes && (preflightRes.status === 401 || preflightRes.status === 403)) {
          setPreflight(null);
        }
      } catch {
        // Tolerate test harnesses that only mock the settings endpoint.
      }
    } catch {
      // Tolerate unmocked endpoints in unit test harnesses cleanly.
    }
  }, [adminAllowed]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const submitToggle = async (targetEnforced: boolean, stepUpToken: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPendingEnforce(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/services/execution-choices/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          executionChoicesEnforced: targetEnforced,
          stepUpToken,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.message || data.error || 'Could not update execution choices enforcement.');
        return;
      }
      const next = Boolean(data.executionChoicesEnforced);
      setEnforced(next);
      setUpdatedAt(typeof data.updatedAt === 'string' ? data.updatedAt : null);
      setUpdatedByPrincipalId(
        typeof data.updatedByPrincipalId === 'string' ? data.updatedByPrincipalId : null,
      );
      setNotice(
        next
          ? 'Execution choices enforcement turned ON.'
          : 'Execution choices enforcement turned OFF.',
      );
      await loadState();
    } catch {
      setError('Could not update execution choices enforcement.');
    } finally {
      setBusy(false);
    }
  };

  if (enforced === null) {
    return null;
  }

  const reasonEntries = preflight
    ? Object.entries(preflight.counts.wouldRefuseByReason).filter(([, count]) => count > 0)
    : [];

  return (
    <section className="csc-panel" aria-label="Execution choices enforcement switch">
      <div className="csc-header">
        <div>
          <div className="csc-title-row">
            <h2>Execution Choices Enforcement</h2>
            <HelpTip
              label="Help: Execution choices enforcement"
              title="Execution choices enforcement"
              docPath="/docs/services#execution-choices-enforcement"
            >
              Requires Tasks and Blueprints to use governed Automation Connectors and valid
              execution profile choices instead of legacy free-form runs. Turning this on does
              not remove existing assignees.
            </HelpTip>
          </div>
          <p className="csc-subtitle">
            Requires Tasks and Blueprints to use governed Automation Connectors and valid execution profile choices instead of legacy free-form runs.
          </p>
        </div>
        <span className={`csc-status ${enforced ? 'csc-status--on' : 'csc-status--off'}`}>
          {enforced ? 'Enforcement: ON' : 'Enforcement: OFF'}
        </span>
      </div>

      {notice && <p className="csc-notice" role="status">{notice}</p>}
      {error && <p className="csc-error" role="alert">{error}</p>}

      {(updatedAt || updatedByPrincipalId) && (
        <p className="csc-subtitle">
          Last changed
          {updatedByPrincipalId
            ? ` by ${updatedByPrincipalId === me?.id ? 'you' : updatedByPrincipalId}`
            : ''}
          {updatedAt ? ` on ${formatDateTime(updatedAt)}` : ''}.
        </p>
      )}

      {adminAllowed && preflight && (
        <>
          <dl className="csc-summary" aria-label="Execution choices preflight summary">
            <div className="csc-metric">
              <dt>Would-refuse audit events ({preflight.windowDays}d)</dt>
              <dd>
                {preflight.counts.wouldRefuseAuditCount}
                {reasonEntries.length > 0
                  ? ` (${reasonEntries.map(([r, c]) => `${r}: ${c}`).join(', ')})`
                  : ''}
              </dd>
            </div>
            <div className="csc-metric">
              <dt>Open Tasks with unoffered choices</dt>
              <dd>{preflight.counts.affectedOpenTaskCount}</dd>
            </div>
            <div className="csc-metric">
              <dt>Project / Phase defaults affected</dt>
              <dd>{preflight.counts.affectedDefaultCount}</dd>
            </div>
            <div className="csc-metric">
              <dt>Published Blueprints affected</dt>
              <dd>{preflight.counts.affectedBlueprintCount}</dd>
            </div>
          </dl>

          {preflight.recentWouldRefuseSamples.length > 0 && (
            <PagedDisclosureList
              title={`Recent would-refuse audit events (${preflight.windowDays}d)`}
              items={preflight.recentWouldRefuseSamples}
              itemKey={(s) => s.id}
              searchPlaceholder="Filter audit samples by reason, role, or resource..."
              filterText={(s) => `${s.reason} ${s.role ?? ''} ${s.field ?? ''} ${s.resourceType} ${s.resourceId ?? ''}`}
              roleValue={(s) => s.role ?? undefined}
              roleOptions={[
                { value: 'implementer', label: 'Implementer' },
                { value: 'shepherd', label: 'Shepherd' },
                { value: 'verifier', label: 'Verifier' },
              ]}
              tone="warning"
              listClassName="csc-list"
              testId="ec-preflight-audit"
              renderItem={(s) => (
                <li className="csc-item">
                  <strong>{s.reason}{s.role ? ` · ${s.role}` : ''}</strong>
                  <span>
                    Target: {s.resourceType}{s.resourceId ? ` ${s.resourceId}` : ''}
                    {s.field ? ` · Field: ${s.field}` : ''} · {formatDateTime(s.occurredAt)}
                  </span>
                </li>
              )}
            />
          )}

          {preflight.affectedOpenTasks.length > 0 && (
            <PagedDisclosureList
              title="Open Tasks with unoffered execution choices"
              items={preflight.affectedOpenTasks}
              itemKey={(t) => `${t.targetId}-${t.role}`}
              searchPlaceholder="Filter tasks by title, connector, or finding..."
              filterText={(t) => `${t.targetTitle} ${t.role} ${t.serviceSlug || t.serviceName} ${t.findings.map((f) => f.address).join(' ')}`}
              roleValue={(t) => t.role}
              roleOptions={[
                { value: 'implementer', label: 'Implementer' },
                { value: 'shepherd', label: 'Shepherd' },
                { value: 'verifier', label: 'Verifier' },
              ]}
              tone="warning"
              listClassName="csc-list"
              testId="ec-preflight-tasks"
              renderItem={(t) => (
                <li className="csc-item">
                  <strong>{t.targetTitle || t.targetId} · {t.role}</strong>
                  <span>
                    Connector: {t.serviceSlug || t.serviceName || t.serviceId}
                    {t.targetStatus ? ` · Status: ${t.targetStatus}` : ''}
                    {t.findings.length > 0
                      ? ` · Findings: ${t.findings.map((f) => f.address).join(', ')}`
                      : ` · Classes: ${t.classes.join(', ')}`}
                  </span>
                </li>
              )}
            />
          )}

          {preflight.affectedDefaults.length > 0 && (
            <PagedDisclosureList
              title="Project & Phase defaults with unoffered choices"
              items={preflight.affectedDefaults}
              itemKey={(d) => `${d.targetType}-${d.targetId}-${d.role}`}
              searchPlaceholder="Filter defaults by scope, connector, or finding..."
              filterText={(d) => `${d.targetType} ${d.targetTitle} ${d.role} ${d.serviceSlug || d.serviceName} ${d.findings.map((f) => f.address).join(' ')}`}
              roleValue={(d) => d.role}
              roleOptions={[
                { value: 'shepherd', label: 'Shepherd' },
                { value: 'verifier', label: 'Verifier' },
              ]}
              tone="warning"
              listClassName="csc-list"
              testId="ec-preflight-defaults"
              renderItem={(d) => (
                <li className="csc-item">
                  <strong>{d.targetType === 'phase_default' ? 'Phase' : 'Project'} {d.targetTitle} · {d.role}</strong>
                  <span>
                    Connector: {d.serviceSlug || d.serviceName || d.serviceId}
                    {d.findings.length > 0
                      ? ` · Findings: ${d.findings.map((f) => f.address).join(', ')}`
                      : ` · Classes: ${d.classes.join(', ')}`}
                  </span>
                </li>
              )}
            />
          )}

          {preflight.affectedBlueprints.length > 0 && (
            <PagedDisclosureList
              title="Published Blueprints with unoffered choices"
              items={preflight.affectedBlueprints}
              itemKey={(b) => `${b.targetId}-${b.taskKey ?? ''}-${b.role}`}
              searchPlaceholder="Filter blueprints by key, task, connector, or finding..."
              filterText={(b) => `${b.targetTitle} ${b.taskKey ?? ''} ${b.role} ${b.serviceSlug || b.serviceName} ${b.findings.map((f) => f.address).join(' ')}`}
              roleValue={(b) => b.role}
              roleOptions={[
                { value: 'implementer', label: 'Implementer' },
                { value: 'shepherd', label: 'Shepherd' },
                { value: 'verifier', label: 'Verifier' },
              ]}
              tone="warning"
              listClassName="csc-list"
              testId="ec-preflight-blueprints"
              renderItem={(b) => (
                <li className="csc-item">
                  <strong>{b.targetTitle}{b.taskKey ? ` (${b.taskKey})` : ''} · {b.role}</strong>
                  <span>
                    Connector: {b.serviceSlug || b.serviceName || b.serviceId}
                    {b.findings.length > 0
                      ? ` · Findings: ${b.findings.map((f) => f.address).join(', ')}`
                      : ` · Classes: ${b.classes.join(', ')}`}
                  </span>
                </li>
              )}
            />
          )}
        </>
      )}

      {adminAllowed ? (
        <div className="csc-actions">
          {!enforced ? (
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={() => setPendingEnforce(true)}
            >
              Enable execution choices enforcement
            </Button>
          ) : (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => setPendingEnforce(false)}
            >
              Disable execution choices enforcement
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => { void loadState(); }}
          >
            Refresh preflight
          </Button>
        </div>
      ) : (
        <p className="csc-subtitle">
          Administrator login session required to change this setting.
        </p>
      )}

      {pendingEnforce !== null && (
        <StepUpDialog
          action="service.execution_choices.enforce"
          targetId="execution-choices-settings"
          description={
            pendingEnforce
              ? 'Enable board-wide execution choices enforcement across Tasks, defaults, and Blueprints.'
              : 'Disable board-wide execution choices enforcement.'
          }
          onToken={(token) => { void submitToggle(pendingEnforce, token); }}
          onCancel={() => setPendingEnforce(null)}
        />
      )}
    </section>
  );
};
