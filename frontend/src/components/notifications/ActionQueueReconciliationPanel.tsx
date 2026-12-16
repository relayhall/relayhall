import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Camera, CheckCircle2, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Button } from '../Button';
import { ScrollTable } from '../ui/ScrollTable';
import { formatDateTime } from '../../utils/dateFormat';
import {
  BUCKET_LABELS,
  captureReconciliationSnapshot,
  fetchProjectRolloutPreview,
  fetchReconciliation,
  fetchReconciliationSnapshots,
  rollbackProjectRolloutPolicy,
  updateProjectRolloutPolicy,
  verifyProjectIsolation,
  type IsolationVerificationResult,
  type ReconciliationBucket,
  type ReconciliationSnapshotRecord,
  type ReconciliationSummary,
  type RolloutMode,
  type RolloutPreviewResult,
} from './reconciliation';

const ORDERED_BUCKETS: ReconciliationBucket[] = [
  'needs_routing',
  'active_review',
  'open_human_question',
  'expired_authority',
  'dependency_wait',
  'real_retries',
  'unclassified_idle',
];

export const ActionQueueReconciliationPanel: React.FC = () => {
  const [summary, setSummary] = useState<ReconciliationSummary | null>(null);
  const [snapshots, setSnapshots] = useState<ReconciliationSnapshotRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [preview, setPreview] = useState<RolloutPreviewResult | null>(null);
  const [verification, setVerification] = useState<IsolationVerificationResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const [rolloutMode, setRolloutMode] = useState<RolloutMode>('preview_only');
  const [deviceIdInput, setDeviceIdInput] = useState('');
  const [allowVerifier, setAllowVerifier] = useState(true);
  const [allowShepherd, setAllowShepherd] = useState(true);
  const [allowWorker, setAllowWorker] = useState(true);
  const [policyReason, setPolicyReason] = useState('');
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [capturingSnapshot, setCapturingSnapshot] = useState(false);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const [rec, snaps] = await Promise.all([
        fetchReconciliation(null, signal),
        fetchReconciliationSnapshots(null),
      ]);
      if (signal?.aborted) return;
      setSummary(rec);
      setSnapshots(snaps);
      const firstProject = rec.byProject.find((p) => p.projectId)?.projectId ?? '';
      setActiveProjectId((prev) => prev || firstProject);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : 'Could not load action queue reconciliation');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void loadAll(ctrl.signal);
    return () => ctrl.abort();
  }, [loadAll]);

  const loadProjectPreview = useCallback(async (projectId: string) => {
    if (!projectId) {
      setPreview(null);
      setVerification(null);
      return;
    }
    setPreviewLoading(true);
    setError(null);
    try {
      const [prev, ver] = await Promise.all([
        fetchProjectRolloutPreview(projectId),
        verifyProjectIsolation(projectId).catch(() => null),
      ]);
      setPreview(prev);
      setVerification(ver);
      setRolloutMode(prev.currentPolicy.rolloutMode === 'disabled' ? 'preview_only' : prev.currentPolicy.rolloutMode);
      setDeviceIdInput(prev.currentPolicy.approvedTestDeviceId ?? '');
      setAllowVerifier(prev.currentPolicy.allowVerifierRole);
      setAllowShepherd(prev.currentPolicy.allowShepherdRole);
      setAllowWorker(prev.currentPolicy.allowWorkerRole);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load project rollout preview');
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeProjectId) void loadProjectPreview(activeProjectId);
  }, [activeProjectId, loadProjectPreview]);

  async function handleCaptureSnapshot() {
    setCapturingSnapshot(true);
    setError(null);
    setStatusMessage(null);
    try {
      const snap = await captureReconciliationSnapshot(activeProjectId || null);
      setSnapshots((prev) => [snap, ...prev]);
      setStatusMessage(`Captured ${snap.snapshotKind} snapshot (${snap.totalItems} total, ${snap.humanRequiredCount} human, ${snap.agentEligibleCount} agent-eligible).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not capture snapshot');
    } finally {
      setCapturingSnapshot(false);
    }
  }

  async function handleApplyPolicy(event: React.FormEvent) {
    event.preventDefault();
    if (!activeProjectId) return;
    setSavingPolicy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const result = await updateProjectRolloutPolicy(activeProjectId, {
        rolloutMode,
        approvedTestDeviceId: deviceIdInput.trim() || null,
        allowVerifierRole: allowVerifier,
        allowShepherdRole: allowShepherd,
        allowWorkerRole: allowWorker,
        preserveExplicitHumanRequests: true,
        reason: policyReason.trim(),
      });
      setPolicyReason('');
      setStatusMessage(`Saved rollout policy (${result.policy.rolloutMode}) for ${result.policy.projectName}.`);
      await Promise.all([loadProjectPreview(activeProjectId), loadAll()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save rollout policy');
    } finally {
      setSavingPolicy(false);
    }
  }

  async function handleRollback() {
    if (!activeProjectId) return;
    setSavingPolicy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const result = await rollbackProjectRolloutPolicy(
        activeProjectId,
        policyReason.trim() || 'Operator disabled staged rollout from Action Center reconciliation panel',
      );
      setPolicyReason('');
      setStatusMessage(`Rolled back ${result.policy.projectName} to disabled.`);
      await Promise.all([loadProjectPreview(activeProjectId), loadAll()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not roll back rollout policy');
    } finally {
      setSavingPolicy(false);
    }
  }

  const projects = summary?.byProject.filter((p) => p.projectId !== null) ?? [];

  return (
    <section
      className="action-reconcile-panel"
      aria-labelledby="action-reconcile-heading"
    >
      <div className="action-reconcile-header">
        <div>
          <h3 id="action-reconcile-heading">Backlog Reconciliation &amp; Staged Agent Rollout</h3>
          <p className="action-reconcile-subtitle">
            Read-only classification of open Action Center items against Task, criteria, dependency, and authority state. Rollout stays disabled by default per project and never mutates live seen marks.
          </p>
        </div>
        <div className="action-reconcile-actions">
          <Button
            variant="secondary"
            size="compact"
            icon={<RefreshCw size={16} />}
            onClick={() => { void loadAll(); }}
            disabled={loading}
          >
            Re-run check
          </Button>
          <Button
            variant="secondary"
            size="compact"
            icon={<Camera size={16} />}
            onClick={() => { void handleCaptureSnapshot(); }}
            disabled={capturingSnapshot || loading}
          >
            {capturingSnapshot ? 'Capturing…' : 'Capture snapshot'}
          </Button>
        </div>
      </div>

      {statusMessage && (
        <div className="action-reconcile-banner action-reconcile-banner--ok" role="status" aria-live="polite">
          <CheckCircle2 size={16} />
          <span>{statusMessage}</span>
        </div>
      )}
      {error && (
        <div className="action-reconcile-banner action-reconcile-banner--error" role="alert">
          <ShieldAlert size={16} />
          <span>{error}</span>
        </div>
      )}

      {loading && !summary ? (
        <p className="action-reconcile-empty" role="status">Reconciling open Action Center items…</p>
      ) : summary ? (
        <>
          <div className="action-reconcile-kpis" aria-label="Reconciliation summary metrics">
            <div className="action-reconcile-kpi">
              <span className="action-reconcile-kpi-label">Live open actions</span>
              <strong className="action-reconcile-kpi-value">{summary.totals.total}</strong>
              <span className="action-reconcile-kpi-meta">
                Baseline {summary.baseline.total} ({summary.deltaVsBaseline.totalDelta >= 0 ? `+${summary.deltaVsBaseline.totalDelta}` : summary.deltaVsBaseline.totalDelta})
              </span>
            </div>
            <div className="action-reconcile-kpi">
              <span className="action-reconcile-kpi-label">Unseen items</span>
              <strong className="action-reconcile-kpi-value">{summary.totals.unseen}</strong>
              <span className="action-reconcile-kpi-meta">
                Baseline {summary.baseline.unseen} ({summary.preservedSeenCount} seen preserved)
              </span>
            </div>
            <div className="action-reconcile-kpi">
              <span className="action-reconcile-kpi-label">Human required</span>
              <strong className="action-reconcile-kpi-value">{summary.totals.humanRequired}</strong>
              <span className="action-reconcile-kpi-meta">Decisions, escalations, expired auth</span>
            </div>
            <div className="action-reconcile-kpi">
              <span className="action-reconcile-kpi-label">Agent eligible</span>
              <strong className="action-reconcile-kpi-value">{summary.totals.agentEligible}</strong>
              <span className="action-reconcile-kpi-meta">Only when project opt-in is enabled</span>
            </div>
          </div>

          <div className="action-reconcile-grid">
            <div className="action-reconcile-card">
              <h4>Classification Buckets</h4>
              <ul className="action-reconcile-bucket-list">
                {ORDERED_BUCKETS.map((bucket) => (
                  <li key={bucket} className="action-reconcile-bucket-row">
                    <span>{BUCKET_LABELS[bucket]}</span>
                    <strong>{summary.totals.byBucket[bucket]}</strong>
                  </li>
                ))}
              </ul>
            </div>

            <div className="action-reconcile-card">
              <h4>Projects &amp; Recent Snapshots</h4>
              {snapshots.length > 0 ? (
                <ul className="action-reconcile-snapshot-list">
                  {snapshots.slice(0, 4).map((s) => (
                    <li key={s.id}>
                      <span>{s.snapshotKind} · {s.totalItems} items ({s.humanRequiredCount} human / {s.agentEligibleCount} agent)</span>
                      <time dateTime={s.createdAt}>{formatDateTime(s.createdAt, s.createdAt)}</time>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="action-reconcile-muted">No reconciliation snapshots captured yet.</p>
              )}
            </div>
          </div>

          {projects.length > 0 && (
            <div className="action-reconcile-project-section">
              <div className="action-reconcile-project-bar">
                <label htmlFor="action-reconcile-project-select">Project opt-in preview</label>
                <select
                  id="action-reconcile-project-select"
                  className="action-reconcile-select"
                  value={activeProjectId}
                  onChange={(e) => setActiveProjectId(e.target.value)}
                >
                  {projects.map((p) => (
                    <option key={p.projectId!} value={p.projectId!}>
                      {p.projectName} ({p.total} actions · {p.agentEligible} agent-eligible)
                    </option>
                  ))}
                </select>
              </div>

              {previewLoading && <p className="action-reconcile-empty" role="status">Computing dry-run migration preview…</p>}

              {preview && !previewLoading && (
                <div className="action-reconcile-preview-box">
                  <div className="action-reconcile-policy-summary">
                    <span className="action-reconcile-badge">
                      Policy: {preview.currentPolicy.rolloutMode}
                    </span>
                    <span>Evaluated tasks: <strong>{preview.summary.totalEvaluatedTasks}</strong></span>
                    <span>Agent eligible: <strong>{preview.summary.agentEligibleTasks}</strong></span>
                    <span>Human preserved: <strong>{preview.summary.humanPreservedTasks}</strong></span>
                    <span>Independence violations: <strong>{preview.summary.roleIndependenceViolations}</strong></span>
                    {verification && (
                      <span className="action-reconcile-badge action-reconcile-badge--ok">
                        <ShieldCheck size={16} />
                        Non-drain verified ({verification.nonDrainCheck.silentDrainBlocked ? 'OK' : 'Check'})
                      </span>
                    )}
                  </div>

                  {preview.missingOwnerGrants.length > 0 && (
                    <div className="action-reconcile-banner action-reconcile-banner--warn" role="status">
                      <ShieldAlert size={16} />
                      <div>
                        <strong>Missing owner grants ({preview.missingOwnerGrants.length}) — not auto-granted:</strong>{' '}
                        {preview.missingOwnerGrants.map((g) => `${g.handle} (${g.requiredGrant})`).join(', ')}
                      </div>
                    </div>
                  )}

                  {preview.owners.length > 0 && (
                    <ScrollTable caption={`Dry-run staged rollout preview by owner for ${preview.projectName}`}>
                      <table className="action-reconcile-table">
                        <thead>
                          <tr>
                            <th scope="col">Owner</th>
                            <th scope="col">Task</th>
                            <th scope="col">Bucket</th>
                            <th scope="col">Proposed Role</th>
                            <th scope="col">Preservation / Independence</th>
                          </tr>
                        </thead>
                        <tbody>
                          {preview.owners.flatMap((owner) =>
                            owner.tasks.map((task) => (
                              <tr key={task.taskId}>
                                <td>{owner.ownerHandle}</td>
                                <td>
                                  <Link to={`/tasks/${task.taskId}`}>{task.title}</Link>
                                </td>
                                <td>{BUCKET_LABELS[task.bucket]}</td>
                                <td>{task.eligibleForRollout ? task.proposedAgentRole : 'human only'}</td>
                                <td>
                                  {task.preservationReason
                                    ? task.preservationReason
                                    : task.roleIndependenceOk
                                      ? 'Independent roles verified'
                                      : 'Verifier matches Worker'}
                                </td>
                              </tr>
                            )),
                          )}
                        </tbody>
                      </table>
                    </ScrollTable>
                  )}

                  <form className="action-reconcile-policy-form" onSubmit={handleApplyPolicy}>
                    <h4>Per-Project Rollout Opt-In Control ({preview.projectName})</h4>
                    <div className="action-reconcile-form-row">
                      <div className="action-reconcile-field">
                        <label htmlFor="action-reconcile-mode">Rollout mode</label>
                        <select
                          id="action-reconcile-mode"
                          className="action-reconcile-select"
                          value={rolloutMode}
                          onChange={(e) => setRolloutMode(e.target.value as RolloutMode)}
                        >
                          <option value="disabled">disabled (default)</option>
                          <option value="preview_only">preview_only</option>
                          <option value="enabled">enabled (isolated project only)</option>
                        </select>
                      </div>
                      <div className="action-reconcile-field">
                        <label htmlFor="action-reconcile-device">Approved test device / connector ID</label>
                        <input
                          id="action-reconcile-device"
                          type="text"
                          className="action-reconcile-input"
                          value={deviceIdInput}
                          onChange={(e) => setDeviceIdInput(e.target.value)}
                          placeholder="UUID required for enabled mode"
                        />
                      </div>
                      <div className="action-reconcile-field action-reconcile-field--wide">
                        <label htmlFor="action-reconcile-reason">Audit reason</label>
                        <input
                          id="action-reconcile-reason"
                          type="text"
                          className="action-reconcile-input"
                          value={policyReason}
                          onChange={(e) => setPolicyReason(e.target.value)}
                          placeholder="Reason recorded in immutable rollout audit"
                          required
                        />
                      </div>
                    </div>
                    <div className="action-reconcile-checkboxes">
                      <label>
                        <input type="checkbox" checked={allowVerifier} onChange={(e) => setAllowVerifier(e.target.checked)} />
                        Allow Verifier role
                      </label>
                      <label>
                        <input type="checkbox" checked={allowShepherd} onChange={(e) => setAllowShepherd(e.target.checked)} />
                        Allow Shepherd role
                      </label>
                      <label>
                        <input type="checkbox" checked={allowWorker} onChange={(e) => setAllowWorker(e.target.checked)} />
                        Allow Worker role
                      </label>
                    </div>
                    <div className="action-reconcile-form-buttons">
                      <Button type="submit" variant="primary" size="compact" disabled={savingPolicy}>
                        {savingPolicy ? 'Saving…' : 'Save rollout policy'}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="compact"
                        icon={<RotateCcw size={16} />}
                        onClick={() => { void handleRollback(); }}
                        disabled={savingPolicy || preview.currentPolicy.rolloutMode === 'disabled'}
                      >
                        Rollback to disabled
                      </Button>
                    </div>
                  </form>
                </div>
              )}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
};
