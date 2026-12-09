import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '../Button';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { installDialogKeyboard } from '../ui/ScrollTable';
import { compartmentText, type KnowledgeSource } from './knowledgeModel';
import type { KnowledgeReaderItem } from './KnowledgeReader';
import {
  commitDocumentUpload,
  DEFAULT_DOCUMENT_MAX_BYTES,
  DOCUMENT_DESTINATION_OPTIONS,
  DocumentUploadRefusalError,
  fetchDocumentStatus,
  formatAudienceLines,
  formatBytes,
  formatDigestionStatus,
  formatDocumentTargetDisplay,
  loadDocumentSharedWriterStatus,
  loadWritableProjects,
  newDocumentCommitIdempotencyKey,
  previewDocumentUpload,
  proposeDocumentUpload,
  uploadableDocumentSourcesOf,
  type DocumentCommitReceipt,
  type DocumentDestinationKind,
  type DocumentProposalView,
  type DocumentStatusView,
  type TaskUploadContext,
  type WritableProject,
} from './knowledgeDocumentUpload';
import './KnowledgeNoteEditor.css';

type UploadStep =
  | { kind: 'select' }
  | { kind: 'preview'; proposal: DocumentProposalView; commitKey: string }
  | { kind: 'committed'; receipt: DocumentCommitReceipt; status: DocumentStatusView | null };

export interface KnowledgeDocumentUploadProps {
  sources: readonly KnowledgeSource[];
  onClose: () => void;
  onOpenCommitted?: (item: KnowledgeReaderItem) => void;
  onCommitted?: (receipt: DocumentCommitReceipt) => Promise<void> | void;
  taskContext?: TaskUploadContext | null;
  defaultProjectId?: string | null;
}

export const KnowledgeDocumentUpload: React.FC<KnowledgeDocumentUploadProps> = ({
  sources,
  onClose,
  onOpenCommitted,
  onCommitted,
  taskContext = null,
  defaultProjectId = null,
}) => {
  const uploadableSources = useMemo(() => uploadableDocumentSourcesOf(sources), [sources]);
  const [sourceId, setSourceId] = useState<string>(() => uploadableSources[0]?.id ?? '');
  const [destination, setDestination] = useState<DocumentDestinationKind>(() => (defaultProjectId ? 'project' : 'default'));
  const [projectId, setProjectId] = useState<string>(() => defaultProjectId ?? '');
  const [projects, setProjects] = useState<WritableProject[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState('');
  const projectsLoadedRef = useRef(false);

  const [canWriteShared, setCanWriteShared] = useState<boolean>(false);
  const [sharedWriterChecked, setSharedWriterChecked] = useState<boolean>(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  const [step, setStep] = useState<UploadStep>({ kind: 'select' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [errorAuditRef, setErrorAuditRef] = useState('');

  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const headingId = useId();
  const sourceFieldId = useId();
  const projectFieldId = useId();
  const fileFieldId = useId();

  useEffect(() => {
    if (uploadableSources.length > 0 && !uploadableSources.some((s) => s.id === sourceId)) {
      setSourceId(uploadableSources[0].id);
    }
  }, [uploadableSources, sourceId]);

  useEffect(() => installDialogKeyboard(() => panelRef.current, () => onCloseRef.current()), []);

  useEffect(() => {
    if (taskContext) return undefined;
    const controller = new AbortController();
    setSharedWriterChecked(false);
    void loadDocumentSharedWriterStatus(sourceId || null, controller.signal)
      .then((allowed) => {
        if (controller.signal.aborted) return;
        setCanWriteShared(allowed);
        setSharedWriterChecked(true);
        if (!allowed && destination === 'shared') {
          setDestination('default');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCanWriteShared(false);
          setSharedWriterChecked(true);
        }
      });
    return () => controller.abort();
  }, [sourceId, taskContext, destination]);

  useEffect(() => {
    if (taskContext || destination !== 'project' || projectsLoadedRef.current) return undefined;
    const controller = new AbortController();
    setProjectsLoading(true);
    setProjectsError('');
    void loadWritableProjects(controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        projectsLoadedRef.current = true;
        setProjects(list);
        setProjectId((prev) => (list.length > 0 && !list.some((p) => p.id === prev) ? list[0].id : prev));
        setProjectsLoading(false);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setProjectsError(caught instanceof Error ? caught.message : 'Could not load Projects right now.');
        setProjectsLoading(false);
      });
    return () => controller.abort();
  }, [destination, taskContext]);

  const activeSource = uploadableSources.find((s) => s.id === sourceId) ?? uploadableSources[0];
  const acceptAttr = [
    ...(activeSource?.documents?.mediaTypes ?? []),
    ...(activeSource?.media?.mediaTypes ?? []),
  ].filter((v, idx, arr) => arr.indexOf(v) === idx).join(',') || undefined;
  const maxBytes = activeSource?.documents?.maxBytes ?? DEFAULT_DOCUMENT_MAX_BYTES;
  const mediaConfig = activeSource?.media ?? null;

  const destinationOptions: Array<SegmentedOption<DocumentDestinationKind>> = useMemo(
    () =>
      DOCUMENT_DESTINATION_OPTIONS.map((option) => ({
        value: option.value,
        label: option.label,
        disabled: option.value === 'shared' && sharedWriterChecked && !canWriteShared,
      })),
    [canWriteShared, sharedWriterChecked],
  );

  const activeDestination =
    DOCUMENT_DESTINATION_OPTIONS.find((option) => option.value === destination) ?? DOCUMENT_DESTINATION_OPTIONS[0];

  const selectedSourceName = (id: string): string =>
    sources.find((s) => s.id === id)?.name ?? 'Knowledge source';

  const clearError = () => {
    setError('');
    setErrorAuditRef('');
  };

  const applyCaughtError = (caught: unknown) => {
    if (caught instanceof DocumentUploadRefusalError) {
      setError(caught.message);
      setErrorAuditRef(caught.details.auditRef ?? '');
      return;
    }
    setError(caught instanceof Error ? caught.message : 'Could not complete the document upload.');
    setErrorAuditRef('');
  };

  const handlePropose = async (event: React.FormEvent) => {
    event.preventDefault();
    clearError();
    if (!selectedFile) {
      setError('Choose a file to upload.');
      return;
    }
    if (!taskContext && destination === 'shared' && sharedWriterChecked && !canWriteShared) {
      setError('Documentation uploads are restricted to listed shared writers.');
      return;
    }
    if (!taskContext && destination === 'project' && !projectId.trim()) {
      setError('Select a Project for this upload.');
      return;
    }
    setBusy(true);
    try {
      const proposal = await proposeDocumentUpload({
        sourceId: sourceId || null,
        file: selectedFile,
        destination,
        projectId,
        taskContext,
        maxBytes,
        mediaConfig,
      });
      setStep({ kind: 'preview', proposal, commitKey: newDocumentCommitIdempotencyKey() });
    } catch (caught) {
      applyCaughtError(caught);
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshPreview = async () => {
    if (step.kind !== 'preview') return;
    clearError();
    setBusy(true);
    try {
      const refreshed = await previewDocumentUpload({
        sourceId: step.proposal.sourceId || sourceId || null,
        proposal: step.proposal,
      });
      setStep({ kind: 'preview', proposal: refreshed, commitKey: newDocumentCommitIdempotencyKey() });
    } catch (caught) {
      applyCaughtError(caught);
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (step.kind !== 'preview') return;
    clearError();
    setBusy(true);
    try {
      const receipt = await commitDocumentUpload(step.proposal, step.commitKey);
      let status: DocumentStatusView | null = null;
      if (receipt.handle && receipt.sourceId) {
        try {
          status = await fetchDocumentStatus({ sourceId: receipt.sourceId, handle: receipt.handle });
        } catch {
          status = null;
        }
      }
      await onCommitted?.(receipt);
      setStep({ kind: 'committed', receipt, status });
    } catch (caught) {
      applyCaughtError(caught);
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshStatus = async () => {
    if (step.kind !== 'committed' || !step.receipt.handle || !step.receipt.sourceId) return;
    clearError();
    setBusy(true);
    try {
      const nextStatus = await fetchDocumentStatus({
        sourceId: step.receipt.sourceId,
        handle: step.receipt.handle,
      });
      setStep({
        ...step,
        status: nextStatus,
        receipt: {
          ...step.receipt,
          digestionState: nextStatus.digestionState,
          ...(nextStatus.derivedHandle ? { derivedHandle: nextStatus.derivedHandle } : {}),
        },
      });
    } catch (caught) {
      applyCaughtError(caught);
    } finally {
      setBusy(false);
    }
  };

  const resetForAnother = () => {
    clearError();
    setSelectedFile(null);
    setStep({ kind: 'select' });
  };

  return (
    <div
      className="knowledge-note-editor-scrim"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="knowledge-note-editor"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
      >
        <div className="knowledge-note-editor-head">
          <div className="knowledge-note-editor-heading">
            <p className="knowledge-note-editor-eyebrow">Governed document door</p>
            <h2 id={headingId}>
              {step.kind === 'select' && 'Upload document'}
              {step.kind === 'preview' && 'Preview upload and audience'}
              {step.kind === 'committed' && 'Upload committed'}
            </h2>
          </div>
          <Button variant="secondary" size="compact" disabled={busy} onClick={onClose}>
            Close
          </Button>
        </div>

        {error && (
          <div className="knowledge-note-editor-alert" role="alert">
            <p>
              {error}
              {errorAuditRef ? ` Audit reference: ${errorAuditRef}` : ''}
            </p>
          </div>
        )}

        {step.kind === 'select' && (
          <form className="knowledge-note-editor-form" onSubmit={handlePropose} noValidate>
            {uploadableSources.length > 1 && (
              <div className="knowledge-note-editor-field">
                <label htmlFor={sourceFieldId}>Knowledge source</label>
                <select
                  id={sourceFieldId}
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                  disabled={busy}
                >
                  {uploadableSources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {taskContext ? (
              <section className="knowledge-note-editor-card" aria-label="Task upload context">
                <h3>Uploading from Task</h3>
                <p className="knowledge-note-editor-hint">
                  {taskContext.projectId
                    ? `Task "${taskContext.taskTitle}" belongs to Project ${taskContext.projectName || taskContext.projectId}. The file will go to this Project's compartment.`
                    : `Task "${taskContext.taskTitle}" has no Project; this upload will land in your personal compartment.`}
                </p>
              </section>
            ) : (
              <>
                <div className="knowledge-note-editor-field">
                  <span className="knowledge-note-editor-label">Destination</span>
                  <SegmentedControl<DocumentDestinationKind>
                    ariaLabel="Upload destination"
                    options={destinationOptions}
                    value={destination}
                    onChange={(next) => {
                      clearError();
                      setDestination(next);
                    }}
                  />
                  <p className="knowledge-note-editor-hint">
                    {activeDestination.hint}
                    {sharedWriterChecked && !canWriteShared
                      ? ' Documentation is locked because your Account is not a listed shared writer.'
                      : ''}
                  </p>
                </div>

                {destination === 'project' && (
                  <div className="knowledge-note-editor-field">
                    <label htmlFor={projectFieldId}>Project</label>
                    {projectsError ? (
                      <div className="knowledge-note-editor-alert" role="alert">
                        <p>{projectsError}</p>
                      </div>
                    ) : (
                      <select
                        id={projectFieldId}
                        value={projectId}
                        onChange={(e) => setProjectId(e.target.value)}
                        disabled={busy || projectsLoading || projects.length === 0}
                      >
                        {projectsLoading ? (
                          <option value="">Loading Projects…</option>
                        ) : projects.length === 0 ? (
                          <option value="">No Projects available</option>
                        ) : (
                          projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))
                        )}
                      </select>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="knowledge-note-editor-field">
              <label htmlFor={fileFieldId}>File</label>
              <input
                id={fileFieldId}
                type="file"
                accept={acceptAttr}
                disabled={busy}
                onChange={(e) => {
                  clearError();
                  setSelectedFile(e.target.files?.[0] ?? null);
                }}
              />
              <p className="knowledge-note-editor-hint">
                Maximum size: {formatBytes(maxBytes)}{mediaConfig ? ` (audio/video up to ${formatBytes(mediaConfig.maxBytes)})` : ''}. Bytes stream to the knowledge source for inspection before any commit.
              </p>
              {selectedFile && (
                <p className="knowledge-note-editor-hint">
                  Selected: {selectedFile.name} ({formatBytes(selectedFile.size)})
                </p>
              )}
            </div>

            <div className="knowledge-note-editor-actions">
              <Button variant="secondary" type="button" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" disabled={busy || !selectedFile}>
                {busy ? 'Inspecting…' : 'Propose & preview'}
              </Button>
            </div>
          </form>
        )}

        {step.kind === 'preview' && (
          <div className="knowledge-note-editor-preview">
            <section className="knowledge-note-editor-card" aria-label="Target, scan and audience">
              <h3>Preview before commit</h3>
              {step.proposal.notices.map((notice, idx) => (
                <p key={`${idx}-${notice}`} className="knowledge-note-editor-hint">
                  {notice}
                </p>
              ))}
              <dl className="knowledge-note-editor-facts">
                <dt>Destination</dt>
                <dd>{formatDocumentTargetDisplay(step.proposal.compartment, step.proposal.compartmentKind)}</dd>
                <dt>Source</dt>
                <dd>{selectedSourceName(step.proposal.sourceId || sourceId)}</dd>
                <dt>Type</dt>
                <dd>{step.proposal.mediaType}</dd>
                <dt>Size</dt>
                <dd>{formatBytes(step.proposal.byteLength)} ({step.proposal.byteLength} bytes)</dd>
                <dt>Scan</dt>
                <dd>{step.proposal.scanSummary}</dd>
                <dt>Proposal expires</dt>
                <dd>{step.proposal.expiresAt}</dd>
                <dt>Content SHA-256</dt>
                <dd className="knowledge-note-editor-mono">{step.proposal.sha256}</dd>
                <dt>Audit reference</dt>
                <dd className="knowledge-note-editor-mono">{step.proposal.auditRef}</dd>
              </dl>
              <ul className="knowledge-note-editor-audience">
                {formatAudienceLines(step.proposal.audience).map((line, index) => (
                  <li key={`${index}-${line}`}>{line}</li>
                ))}
              </ul>
            </section>

            <section className="knowledge-note-editor-field" aria-label="File sample">
              <span className="knowledge-note-editor-label">Sample</span>
              <pre className="knowledge-note-editor-rendered">
                {step.proposal.sampleText ?? 'No inline text sample returned for this file before commit.'}
              </pre>
            </section>

            <div className="knowledge-note-editor-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={busy}
                onClick={() => {
                  clearError();
                  setStep({ kind: 'select' });
                }}
              >
                Back
              </Button>
              <Button
                variant="secondary"
                type="button"
                disabled={busy}
                onClick={() => void handleRefreshPreview()}
              >
                {busy ? 'Refreshing…' : 'Refresh preview'}
              </Button>
              <Button
                variant="primary"
                type="button"
                disabled={busy}
                onClick={() => void handleCommit()}
              >
                {busy ? 'Committing…' : 'Commit upload'}
              </Button>
            </div>
          </div>
        )}

        {step.kind === 'committed' && (() => {
          const stateCode = step.status?.digestionState ?? step.receipt.digestionState;
          const statusInfo = formatDigestionStatus(stateCode, step.status?.quarantineReason);
          const originalHandle = step.status?.handle ?? step.receipt.handle;
          const derivedHandle = step.status?.derivedHandle ?? step.receipt.derivedHandle;
          return (
            <div className="knowledge-note-editor-committed">
              <div className="knowledge-note-editor-success" role="status">
                <h3>{statusInfo.label}</h3>
                <p>
                  {step.receipt.originalFilename || 'Document'} was committed to{' '}
                  {compartmentText(step.receipt.compartment)}. {statusInfo.detail}
                </p>
              </div>

              <dl className="knowledge-note-editor-facts">
                <dt>Digestion status</dt>
                <dd>{stateCode}</dd>
                <dt>Compartment</dt>
                <dd>{compartmentText(step.receipt.compartment)}</dd>
                <dt>Type</dt>
                <dd>{step.receipt.mediaType}</dd>
                <dt>Size</dt>
                <dd>{formatBytes(step.receipt.byteLength)}</dd>
                <dt>SHA-256</dt>
                <dd className="knowledge-note-editor-mono">{step.receipt.sha256}</dd>
                <dt>Committed at</dt>
                <dd>{step.receipt.committedAt}</dd>
                <dt>Audit reference</dt>
                <dd className="knowledge-note-editor-mono">{step.receipt.auditRef}</dd>
              </dl>

              <div className="knowledge-note-editor-actions">
                <Button variant="secondary" type="button" disabled={busy} onClick={() => void handleRefreshStatus()}>
                  {busy ? 'Checking…' : 'Refresh status'}
                </Button>
                <Button variant="secondary" type="button" onClick={resetForAnother}>
                  Upload another
                </Button>
                {onOpenCommitted && originalHandle && (
                  <Button
                    variant="primary"
                    type="button"
                    onClick={() => {
                      const sourceLabel = selectedSourceName(step.receipt.sourceId || sourceId);
                      const targetHandle = derivedHandle || originalHandle;
                      onClose();
                      onOpenCommitted({
                        handle: targetHandle,
                        ...(step.receipt.noteId ? { noteId: step.receipt.noteId } : {}),
                        title: step.receipt.originalFilename || 'Uploaded document',
                        sourceLabel,
                        sourceId: step.receipt.sourceId || sourceId,
                        facts: [
                          { term: 'Compartment', detail: compartmentText(step.receipt.compartment) },
                          { term: 'Status', detail: statusInfo.label },
                        ],
                        originalHandle,
                        autoLoadAttachment: true,
                      });
                    }}
                  >
                    Open preview
                  </Button>
                )}
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
};
