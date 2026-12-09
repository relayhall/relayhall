import React, { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../Button';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { StepUpDialog } from '../access/StepUpDialog';
import {
  fetchCurrentDescriptor,
  fetchServiceRevision,
  LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION,
  publishKnowledgeSourceDescriptor,
  RegistrationRequestError,
  type ActiveServiceDescriptor,
  type LifecycleWritePreviewResult,
} from '../../utils/knowledgeSourceRegistrationApi';
import './PublishDescriptorDialog.css';

export interface PublishDescriptorDialogProps {
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  currentVersion: number | null;
  onPublished?: (result: LifecycleWritePreviewResult) => void;
  onClose: () => void;
}

const DEFAULT_TEMPLATE = '{\n  "options": []\n}';

/**
 * In-UI 3-step Publish Descriptor dialog (`1abadb70` / E1524):
 * loads the active descriptor, previews `?dryRun=true` structural diff / impact /
 * lifecycle pin acceptance, and completes publish with step-up when required.
 */
export const PublishDescriptorDialog: React.FC<PublishDescriptorDialogProps> = ({
  serviceId,
  serviceName,
  serviceSlug,
  currentVersion,
  onPublished,
  onClose,
}) => {
  const titleId = useId();
  const editorId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [active, setActive] = useState<ActiveServiceDescriptor | null>(null);
  const [revision, setRevision] = useState('');
  const [activeText, setActiveText] = useState(DEFAULT_TEMPLATE);
  const [draftText, setDraftText] = useState(DEFAULT_TEMPLATE);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);
  const [preview, setPreview] = useState<LifecycleWritePreviewResult | null>(null);
  const [allowUnaccepted, setAllowUnaccepted] = useState(false);
  const [needsOverrideStepUp, setNeedsOverrideStepUp] = useState(false);
  const [showStepUp, setShowStepUp] = useState(false);
  const [published, setPublished] = useState<LifecycleWritePreviewResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const rev = await fetchServiceRevision(serviceId);
        let desc: ActiveServiceDescriptor | null = null;
        try {
          desc = await fetchCurrentDescriptor(serviceId);
        } catch (err) {
          if (!(err instanceof RegistrationRequestError && err.status === 404)) {
            throw err;
          }
        }
        if (cancelled) return;
        const formatted = desc ? JSON.stringify(desc.descriptor, null, 2) : DEFAULT_TEMPLATE;
        setRevision(rev);
        setActive(desc);
        setActiveText(formatted);
        setDraftText(formatted);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load current descriptor');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [serviceId]);

  useEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) {
      dialogRef.current?.focus({ preventScroll: true });
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !showStepUp) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, showStepUp]);

  const parseDraft = (): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(draftText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setError('Descriptor JSON must be a JSON object.');
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch {
      setError('Descriptor JSON is not valid JSON.');
      return null;
    }
  };

  const formatDraft = () => {
    setError(null);
    const parsed = parseDraft();
    if (!parsed) return;
    setDraftText(JSON.stringify(parsed, null, 2));
  };

  const resetToActive = () => {
    setError(null);
    setDraftText(activeText);
    setPreview(null);
    setPublished(null);
    setAllowUnaccepted(false);
    setNeedsOverrideStepUp(false);
  };

  const onFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setError(null);
    setDraftText(text);
    setPreview(null);
    setPublished(null);
  };

  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedLabel(label);
      setTimeout(() => setCopiedLabel((prev) => (prev === label ? null : prev)), 2500);
    } catch {
      setCopiedLabel(label);
    }
  };

  const runDryRun = async () => {
    setError(null);
    setPublished(null);
    setNeedsOverrideStepUp(false);
    setAllowUnaccepted(false);
    const descriptor = parseDraft();
    if (!descriptor) return;
    setBusy(true);
    try {
      const rev = revision || (await fetchServiceRevision(serviceId));
      const result = await publishKnowledgeSourceDescriptor(serviceId, {
        descriptor,
        revision: rev,
        dryRun: true,
      });
      setRevision(result.revision);
      setPreview(result);
    } catch (err) {
      if (err instanceof RegistrationRequestError && err.code === 'DESCRIPTOR_UNCHANGED') {
        setError(`No changes detected vs v${active?.version ?? currentVersion ?? 0} — nothing bumped.`);
      } else {
        setError(err instanceof Error ? err.message : 'Preview failed');
      }
    } finally {
      setBusy(false);
    }
  };

  const executePublish = async (opts?: { allowUnaccepted?: boolean; stepUpToken?: string }) => {
    setError(null);
    const descriptor = parseDraft();
    if (!descriptor) return;
    setBusy(true);
    try {
      const rev = revision || (await fetchServiceRevision(serviceId));
      const result = await publishKnowledgeSourceDescriptor(serviceId, {
        descriptor,
        revision: rev,
        ...(opts?.allowUnaccepted ? { allowUnacceptedLifecycleState: true } : {}),
        ...(opts?.stepUpToken ? { stepUpToken: opts.stepUpToken } : {}),
      });
      setRevision(result.revision);
      setPublished(result);
      setNeedsOverrideStepUp(false);
      onPublished?.(result);
    } catch (err) {
      if (err instanceof RegistrationRequestError && err.code === 'LIFECYCLE_STATE_NOT_ACCEPTED') {
        setNeedsOverrideStepUp(true);
        setPreview((prev) => prev ?? {
          dryRun: true,
          revision,
          lifecycleStateDigest: err.lifecycleStateDigest ?? null,
          lifecycleStateAccepted: false,
          diff: null,
          impact: null,
          warnings: [],
        });
        setError(err.message);
      } else if (err instanceof RegistrationRequestError && err.code === 'DESCRIPTOR_UNCHANGED') {
        setError(`No changes detected vs v${active?.version ?? currentVersion ?? 0} — nothing bumped.`);
      } else {
        setError(err instanceof Error ? err.message : 'Publish failed');
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePublishClick = () => {
    if ((preview?.lifecycleStateAccepted === false || needsOverrideStepUp) && allowUnaccepted) {
      setShowStepUp(true);
      return;
    }
    void executePublish();
  };

  const displayedVersion = active?.version ?? currentVersion;
  const diffCount = preview?.diff
    ? preview.diff.added.length + preview.diff.changed.length + preview.diff.withdrawn.length
    : 0;
  const unacceptedPin = preview?.lifecycleStateAccepted === false || needsOverrideStepUp;

  return (
    <div className="pdd-backdrop" role="presentation">
      <div
        ref={dialogRef}
        className="pdd-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="publish-descriptor-dialog"
      >
        <div className="pdd-header">
          <div className="pdd-header-text">
            <h2 id={titleId} className="pdd-title">
              Publish descriptor — {serviceName}
            </h2>
            <p className="pdd-subtitle">
              Edit the capability descriptor JSON, preview structural diff &amp; lifecycle impact, then publish a new immutable version.
            </p>
          </div>
          <div className="pdd-header-actions">
            <Button type="button" variant="secondary" size="compact" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>

        <div className="pdd-meta-row">
          <span>Slug: <strong className="pdd-mono">{serviceSlug}</strong></span>
          <span>Current version: <strong>{displayedVersion ? `v${displayedVersion}` : 'none'}</strong></span>
          {active?.contentHash && (
            <>
              <span>Active hash: <code className="pdd-mono">{active.contentHash}</code></span>
              <Button
                type="button"
                variant="secondary"
                size="compact"
                onClick={() => { void copyText(active.contentHash, 'active-hash'); }}
              >
                {copiedLabel === 'active-hash' ? 'Copied hash' : 'Copy hash'}
              </Button>
            </>
          )}
        </div>

        {loading && <p className="pdd-status-box" role="status">Loading active descriptor...</p>}
        {loadError && <p className="pdd-error-box" role="alert">{loadError}</p>}

        {!loading && !loadError && (
          <>
            <div className="pdd-section">
              <div className="pdd-toolbar">
                <label className="pdd-section-title" htmlFor={editorId}>
                  <strong>Step 1 — Draft descriptor JSON</strong>
                </label>
                <div className="pdd-toolbar-actions">
                  <Button type="button" variant="secondary" size="compact" onClick={formatDraft}>
                    Format JSON
                  </Button>
                  <Button type="button" variant="secondary" size="compact" onClick={resetToActive}>
                    {displayedVersion ? `Reset to v${displayedVersion}` : 'Reset draft'}
                  </Button>
                  <label className="pdd-file-label">
                    <span>Upload .json</span>
                    <input
                      type="file"
                      accept=".json,application/json"
                      className="pdd-file-input"
                      onChange={(e) => { void onFileUpload(e); }}
                    />
                  </label>
                </div>
              </div>
              <textarea
                id={editorId}
                className="pdd-editor"
                value={draftText}
                onChange={(e) => {
                  setDraftText(e.target.value);
                  setError(null);
                  setPreview(null);
                  setPublished(null);
                }}
              />
            </div>

            {error && <p className="pdd-error-box" role="alert">{error}</p>}

            {preview && (
              <div className="pdd-preview-grid" role="region" aria-label="Step 2 — Dry-run preview" aria-live="polite" data-testid="pdd-dryrun-preview">
                <h3 className="pdd-section-title">
                  Step 2 — Dry-run preview
                  {preview.descriptorVersion ? ` (would publish v${preview.descriptorVersion.version})` : ''}
                </h3>

                {preview.diff && (
                  <div className="pdd-section">
                    <div className="pdd-toolbar">
                      <span className="pdd-section-title">
                        <strong>Structural diff</strong> ({preview.diff.added.length} added, {preview.diff.changed.length} changed, {preview.diff.withdrawn.length} withdrawn)
                      </span>
                    </div>
                    {diffCount === 0 ? (
                      <p className="pdd-status-box">No option-choice additions, edits, or removals detected in this diff.</p>
                    ) : (
                      <ul className="pdd-diff-list">
                        {preview.diff.added.map((entry) => (
                          <li key={`add-${entry.address}`} className="pdd-diff-item">
                            <span className="pdd-chip pdd-chip--success">+ Added</span>
                            <code className="pdd-mono">{entry.address}</code>
                            <span>{entry.label}</span>
                          </li>
                        ))}
                        {preview.diff.changed.map((entry) => (
                          <li key={`chg-${entry.address}`} className="pdd-diff-item">
                            <span className="pdd-chip pdd-chip--info">~ Changed</span>
                            <code className="pdd-mono">{entry.address}</code>
                            <span>{entry.fields.join(', ')}</span>
                          </li>
                        ))}
                        {preview.diff.withdrawn.map((entry) => (
                          <li key={`rm-${entry.address}`} className="pdd-diff-item">
                            <span className="pdd-chip pdd-chip--warning">- Withdrawn</span>
                            <code className="pdd-mono">{entry.address}</code>
                            <span>{entry.label}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <details>
                      <summary className="pdd-raw-summary">Raw structural diff JSON</summary>
                      <pre className="pdd-raw-pre">{JSON.stringify(preview.diff, null, 2)}</pre>
                    </details>
                  </div>
                )}

                {preview.impact && (
                  <div className="pdd-section">
                    <span className="pdd-section-title">
                      <strong>Holder impact</strong>
                    </span>
                    <div className="pdd-pin-row">
                      <span
                        className={`pdd-chip ${preview.impact.holders.total > 0 ? 'pdd-chip--warning' : 'pdd-chip--success'}`}
                      >
                        {preview.impact.holders.total === 0
                          ? '0 breaking option removals for readable holders'
                          : `${preview.impact.holders.total} readable holder(s) affected`}
                      </span>
                      <span className="pdd-subtitle">
                        Task roles: {preview.impact.holders.taskRoles} · Project defaults: {preview.impact.holders.projectDefaults} · Phase defaults: {preview.impact.holders.phaseDefaults}
                      </span>
                    </div>
                  </div>
                )}

                {preview.warnings && preview.warnings.length > 0 && (
                  <div className="pdd-section">
                    <span className="pdd-section-title"><strong>Validation warnings ({preview.warnings.length})</strong></span>
                    <ul className="pdd-diff-list">
                      {preview.warnings.map((w, idx) => (
                        <li key={`${w.code}-${w.field}-${idx}`} className="pdd-diff-item">
                          <span className="pdd-chip pdd-chip--warning">{w.code}</span>
                          <code className="pdd-mono">{w.field}</code>
                          <span>{w.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="pdd-pin-card">
                  <div className="pdd-pin-row">
                    <span><strong>Lifecycle re-pin status</strong></span>
                    {preview.lifecycleStateAccepted === true && (
                      <span className="pdd-chip pdd-chip--success">Accepted by host pin</span>
                    )}
                    {unacceptedPin && (
                      <span className="pdd-chip pdd-chip--warning">Pin renewal paused unless host re-pinned</span>
                    )}
                    {preview.lifecycleStateAccepted === null && !needsOverrideStepUp && (
                      <span className="pdd-chip">Unpinned / Not active</span>
                    )}
                  </div>
                  {preview.lifecycleStateDigest && (
                    <div className="pdd-pin-row">
                      <span>New state digest: <code className="pdd-mono">{preview.lifecycleStateDigest}</code></span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="compact"
                        onClick={() => { void copyText(preview.lifecycleStateDigest!, 'next-digest'); }}
                      >
                        {copiedLabel === 'next-digest' ? 'Copied digest' : 'Copy digest'}
                      </Button>
                    </div>
                  )}
                  {unacceptedPin && (
                    <label className="pdd-override-check">
                      <input
                        type="checkbox"
                        checked={allowUnaccepted}
                        onChange={(e) => setAllowUnaccepted(e.target.checked)}
                      />
                      <span>
                        Deliberate stop override: apply this unaccepted state anyway and require step-up confirmation.
                      </span>
                    </label>
                  )}
                </div>
              </div>
            )}

            {published && (
              <div className="pdd-status-box" role="status" aria-live="polite" data-testid="pdd-publish-receipt">
                <strong>
                  Published {published.descriptorVersion ? `v${published.descriptorVersion.version}` : 'new version'}
                </strong>
                {published.descriptorVersion?.contentHash && (
                  <span> · Hash: <code className="pdd-mono">{published.descriptorVersion.contentHash}</code></span>
                )}
                <span> · Audit: <code className="pdd-mono">service.descriptor_publish</code></span>
              </div>
            )}

            <div className="pdd-footer">
              <Button type="button" variant="secondary" disabled={busy} onClick={() => { void runDryRun(); }}>
                Preview changes (dry run)
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={busy || (unacceptedPin && !allowUnaccepted)}
                onClick={handlePublishClick}
              >
                {unacceptedPin && allowUnaccepted
                  ? 'Publish with step-up override'
                  : 'Publish descriptor'}
              </Button>
            </div>
          </>
        )}

        {showStepUp && (
          <StepUpDialog
            action={LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION}
            targetId={serviceId.toLowerCase()}
            description={`Publish descriptor${preview?.descriptorVersion ? ` v${preview.descriptorVersion.version}` : ''} replacing ${displayedVersion ? `v${displayedVersion}` : 'current'} on ${serviceName} (${serviceSlug}) with deliberate lifecycle stop override.`}
            onToken={(token) => {
              setShowStepUp(false);
              void executePublish({ allowUnaccepted: true, stepUpToken: token });
            }}
            onCancel={() => setShowStepUp(false)}
          />
        )}
      </div>
    </div>
  );
};
