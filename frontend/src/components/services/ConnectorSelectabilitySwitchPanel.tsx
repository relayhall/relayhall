import React, { useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import { HelpTip } from '../ui/HelpTip';
import { StepUpDialog } from '../access/StepUpDialog';
import { PagedDisclosureList } from './PagedDisclosureList';
import './ConnectorSelectabilitySwitchPanel.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export interface SwitchPreflightDefaultItem {
  targetType: 'project' | 'phase';
  targetId: string;
  targetName: string;
  projectId: string;
  role: 'implementer' | 'shepherd' | 'verifier';
  serviceId: string;
  serviceSlug: string;
  serviceName: string;
  ownerPrincipalId: string | null;
  namedByPrincipalId: string | null;
  currentBasis: string;
  wouldPass: boolean;
  wouldBasis: string | null;
  reason: string | null;
}

export interface SwitchPreflightTaskItem {
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  projectId: string | null;
  role: 'implementer' | 'shepherd' | 'verifier';
  serviceId: string;
  serviceSlug: string;
  serviceName: string;
  effectiveOwnerId: string | null;
  namedByPrincipalId: string | null;
  currentBasis: string;
  wouldPass: boolean;
  wouldBasis: string | null;
  reason: string | null;
}

export interface SwitchPreflightOwnerlessTask {
  id: string;
  title: string;
  status: string;
  projectId: string | null;
}

export interface SwitchPreflightEmptyVerifierTask {
  id: string;
  title: string;
  status: string;
  projectId: string | null;
  effectiveOwnerId: string | null;
}

export interface SwitchPreflightData {
  connectorSelectabilityEnforced: boolean;
  counts: {
    postClearingDefaultCount: number;
    passingDefaultCount: number;
    failingDefaultCount: number;
    postClearingTaskNamingCount: number;
    passingTaskNamingCount: number;
    failingTaskNamingCount: number;
    legacyOpenTaskNamingCount: number;
    tasksWithoutEffectiveOwnerCount: number;
    tasksWithEmptyVerifierCount: number;
  };
  postClearingDefaults: SwitchPreflightDefaultItem[];
  postClearingTaskNamings: SwitchPreflightTaskItem[];
  tasksWithoutEffectiveOwner: SwitchPreflightOwnerlessTask[];
  tasksWithEmptyVerifier: SwitchPreflightEmptyVerifierTask[];
}

export const ConnectorSelectabilitySwitchPanel: React.FC = () => {
  const [enforced, setEnforced] = useState<boolean | null>(null);
  const [preflight, setPreflight] = useState<SwitchPreflightData | null>(null);
  const [adminAllowed, setAdminAllowed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingEnforce, setPendingEnforce] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    try {
      const [settingsRes, preflightRes] = await Promise.all([
        authenticatedFetch(`${API_BASE}/services/selectability/settings`),
        authenticatedFetch(`${API_BASE}/services/selectability/settings/preflight`),
      ]);
      if (settingsRes.ok) {
        const sData = await settingsRes.json().catch(() => ({}));
        if (typeof sData.connectorSelectabilityEnforced === 'boolean') {
          setEnforced(sData.connectorSelectabilityEnforced);
        }
      }
      if (preflightRes.status === 403 || preflightRes.status === 401) {
        setAdminAllowed(false);
        setPreflight(null);
        return;
      }
      if (preflightRes.ok) {
        const pData = await preflightRes.json().catch(() => null);
        if (pData && pData.counts) {
          setAdminAllowed(true);
          setPreflight(pData as SwitchPreflightData);
          if (typeof pData.connectorSelectabilityEnforced === 'boolean') {
            setEnforced(pData.connectorSelectabilityEnforced);
          }
        }
      }
    } catch {
      // Tolerate unmocked endpoints in unit test harnesses cleanly.
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const submitToggle = async (targetEnforced: boolean, stepUpToken: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPendingEnforce(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/services/selectability/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          connectorSelectabilityEnforced: targetEnforced,
          stepUpToken,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.message || data.error || 'Could not update Connector selectability enforcement.');
        return;
      }
      const next = Boolean(data.connectorSelectabilityEnforced);
      setEnforced(next);
      if (next) {
        const clearedTasks = Array.isArray(data.tasksCleared) ? data.tasksCleared.length : 0;
        const clearedDefaults = Array.isArray(data.defaultsCleared) ? data.defaultsCleared.length : 0;
        setNotice(
          `Connector selectability enforcement turned ON (cleared ${clearedTasks} failing Task naming(s) and ${clearedDefaults} failing default(s)).`,
        );
      } else {
        setNotice('Connector selectability enforcement turned OFF.');
      }
      await loadState();
    } catch {
      setError('Could not update Connector selectability enforcement.');
    } finally {
      setBusy(false);
    }
  };

  if (enforced === null && !adminAllowed) {
    return null;
  }

  const failingDefaults = preflight ? preflight.postClearingDefaults.filter((d) => !d.wouldPass) : [];
  const failingTasks = preflight ? preflight.postClearingTaskNamings.filter((t) => !t.wouldPass) : [];

  return (
    <section className="csc-panel" aria-label="Connector selectability enforcement switch">
      <div className="csc-header">
        <div>
          <div className="csc-title-row">
            <h2>Connector Selectability Enforcement</h2>
            <HelpTip
              label="Help: Connector selectability enforcement"
              title="Connector selectability enforcement"
              docPath="/docs/services#connector-selectability-enforcement"
            >
              Restricts Project defaults and Task role assignments to Connectors explicitly marked
              selectable for that role. Enabling this clears any disallowed assignments shown
              below and notifies those Task owners.
            </HelpTip>
          </div>
          <p className="csc-subtitle">
            Re-validates post-clearing namings and Project/Phase defaults before enforcing Connector selection rules board-wide.
          </p>
        </div>
        {enforced !== null && (
          <span className={`csc-status ${enforced ? 'csc-status--on' : 'csc-status--off'}`}>
            {enforced ? 'Enforcement: ON' : 'Enforcement: OFF'}
          </span>
        )}
      </div>

      {notice && <p className="csc-notice" role="status">{notice}</p>}
      {error && <p className="csc-error" role="alert">{error}</p>}

      {adminAllowed && preflight && (
        <>
          <dl className="csc-summary">
            <div className="csc-metric">
              <dt>Post-clearing defaults</dt>
              <dd>
                {preflight.counts.postClearingDefaultCount} ({preflight.counts.passingDefaultCount} pass, {preflight.counts.failingDefaultCount} will clear)
              </dd>
            </div>
            <div className="csc-metric">
              <dt>Open Task namings</dt>
              <dd>
                {preflight.counts.postClearingTaskNamingCount} ({preflight.counts.passingTaskNamingCount} pass, {preflight.counts.failingTaskNamingCount} will clear)
              </dd>
            </div>
            <div className="csc-metric">
              <dt>Open Tasks without effective owner</dt>
              <dd>{preflight.counts.tasksWithoutEffectiveOwnerCount}</dd>
            </div>
            <div className="csc-metric">
              <dt>Open Tasks with empty Verifier</dt>
              <dd>{preflight.counts.tasksWithEmptyVerifierCount}</dd>
            </div>
          </dl>

          {failingDefaults.length > 0 && (
            <PagedDisclosureList
              title="Defaults that will clear at switch-on"
              items={failingDefaults}
              itemKey={(d) => `${d.targetType}-${d.targetId}-${d.role}`}
              searchPlaceholder="Filter defaults by project, phase, connector, or reason..."
              filterText={(d) => `${d.targetType} ${d.targetName || d.targetId} ${d.role} ${d.serviceSlug || d.serviceId} ${d.reason ?? ''}`}
              roleValue={(d) => d.role}
              roleOptions={[
                { value: 'implementer', label: 'Implementer' },
                { value: 'shepherd', label: 'Shepherd' },
                { value: 'verifier', label: 'Verifier' },
              ]}
              tone="warning"
              listClassName="csc-list"
              testId="csc-preflight-defaults"
              renderItem={(d) => (
                <li className="csc-item">
                  <strong>{d.targetType} {d.targetName || d.targetId} · {d.role}</strong>
                  <span>Connector: {d.serviceSlug || d.serviceId} · Reason: {d.reason ?? 'not_selectable'}</span>
                </li>
              )}
            />
          )}

          {failingTasks.length > 0 && (
            <PagedDisclosureList
              title="Open Task namings that will clear at switch-on"
              items={failingTasks}
              itemKey={(t) => `${t.taskId}-${t.role}`}
              searchPlaceholder="Filter tasks by title, connector, or reason..."
              filterText={(t) => `${t.taskTitle || t.taskId} ${t.role} ${t.serviceSlug || t.serviceId} ${t.reason ?? ''}`}
              roleValue={(t) => t.role}
              roleOptions={[
                { value: 'implementer', label: 'Implementer' },
                { value: 'shepherd', label: 'Shepherd' },
                { value: 'verifier', label: 'Verifier' },
              ]}
              tone="warning"
              listClassName="csc-list"
              testId="csc-preflight-tasks"
              renderItem={(t) => (
                <li className="csc-item">
                  <strong>{t.taskTitle || t.taskId} · {t.role}</strong>
                  <span>Connector: {t.serviceSlug || t.serviceId} · Reason: {t.reason ?? 'not_selectable'}</span>
                </li>
              )}
            />
          )}

          {preflight.tasksWithoutEffectiveOwner.length > 0 && (
            <PagedDisclosureList
              title="Open Tasks with no effective owner"
              items={preflight.tasksWithoutEffectiveOwner}
              itemKey={(t) => t.id}
              searchPlaceholder="Filter tasks by title, id, or status..."
              filterText={(t) => `${t.title || t.id} ${t.status}`}
              tone="warning"
              listClassName="csc-list"
              testId="csc-preflight-no-owner"
              renderItem={(t) => (
                <li className="csc-item">
                  <strong>{t.title || t.id}</strong>
                  <span>Status: {t.status}</span>
                </li>
              )}
            />
          )}

          {preflight.tasksWithEmptyVerifier.length > 0 && (
            <PagedDisclosureList
              title="Open Tasks with empty Verifier"
              items={preflight.tasksWithEmptyVerifier}
              itemKey={(t) => t.id}
              searchPlaceholder="Filter tasks by title, id, or status..."
              filterText={(t) => `${t.title || t.id} ${t.status}`}
              tone="neutral"
              listClassName="csc-list"
              testId="csc-preflight-empty-verifier"
              renderItem={(t) => (
                <li className="csc-item">
                  <strong>{t.title || t.id}</strong>
                  <span>Status: {t.status}</span>
                </li>
              )}
            />
          )}

          <div className="csc-actions">
            {!enforced ? (
              <Button
                type="button"
                variant="primary"
                disabled={busy}
                onClick={() => setPendingEnforce(true)}
              >
                Enable Connector selectability enforcement
              </Button>
            ) : (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => setPendingEnforce(false)}
              >
                Disable Connector selectability enforcement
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
        </>
      )}

      {pendingEnforce !== null && (
        <StepUpDialog
          action="service.selectability.enforce"
          targetId="connector-selectability-settings"
          description={
            pendingEnforce
              ? 'Enable Connector selectability enforcement board-wide. Passing defaults and open Task namings keep their real basis; failing defaults and Task namings are cleared and notified.'
              : 'Disable Connector selectability enforcement board-wide.'
          }
          onToken={(token) => { void submitToggle(pendingEnforce, token); }}
          onCancel={() => setPendingEnforce(null)}
        />
      )}
    </section>
  );
};
