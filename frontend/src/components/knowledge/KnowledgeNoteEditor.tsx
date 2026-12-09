import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '../Button';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { installDialogKeyboard } from '../ui/ScrollTable';
import { compartmentText, type KnowledgeSource } from './knowledgeModel';
import type { KnowledgeReaderItem } from './KnowledgeReader';
import {
  commitNote,
  EDITOR_NOTE_TYPE_OPTIONS,
  formatAudienceLines,
  formatTargetDisplay,
  loadWritableProjects,
  newNoteCommitIdempotencyKey,
  NOTE_DESTINATION_OPTIONS,
  NoteWriteRefusalError,
  previewNote,
  proposeNote,
  validateNoteDraft,
  writableNoteSourcesOf,
  type EditorNoteType,
  type NoteCommitReceipt,
  type NoteDestinationKind,
  type NoteProposalView,
  type WritableProject,
} from './knowledgeNoteWrite';
import './KnowledgeNoteEditor.css';

type EditorStep =
  | { kind: 'compose' }
  | { kind: 'preview'; proposal: NoteProposalView; commitKey: string }
  | { kind: 'committed'; receipt: NoteCommitReceipt; title: string };

const DESTINATION_SEGMENT_OPTIONS: Array<SegmentedOption<NoteDestinationKind>> =
  NOTE_DESTINATION_OPTIONS.map((option) => ({ value: option.value, label: option.label }));

export interface KnowledgeNoteEditorProps {
  sources: readonly KnowledgeSource[];
  onClose: () => void;
  onOpenCommitted?: (item: KnowledgeReaderItem) => void;
}

export const KnowledgeNoteEditor: React.FC<KnowledgeNoteEditorProps> = ({
  sources,
  onClose,
  onOpenCommitted,
}) => {
  const writableSources = useMemo(() => writableNoteSourcesOf(sources), [sources]);
  const [sourceId, setSourceId] = useState<string>(() => writableSources[0]?.id ?? '');
  const [destination, setDestination] = useState<NoteDestinationKind>('default');
  const [projectId, setProjectId] = useState<string>('');
  const [projects, setProjects] = useState<WritableProject[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState('');
  const projectsLoadedRef = useRef(false);

  const [title, setTitle] = useState('');
  const [noteType, setNoteType] = useState<EditorNoteType>('note');
  const [tagsText, setTagsText] = useState('');
  const [content, setContent] = useState('');

  const [step, setStep] = useState<EditorStep>({ kind: 'compose' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [errorAuditRef, setErrorAuditRef] = useState('');

  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const headingId = useId();
  const sourceFieldId = useId();
  const projectFieldId = useId();
  const titleFieldId = useId();
  const typeFieldId = useId();
  const tagsFieldId = useId();
  const contentFieldId = useId();

  useEffect(() => {
    if (writableSources.length > 0 && !writableSources.some((s) => s.id === sourceId)) {
      setSourceId(writableSources[0].id);
    }
  }, [writableSources, sourceId]);

  useEffect(() => installDialogKeyboard(() => panelRef.current, () => onCloseRef.current()), []);

  useEffect(() => {
    if (destination !== 'project' || projectsLoadedRef.current) return undefined;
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
  }, [destination]);

  const activeDestination = NOTE_DESTINATION_OPTIONS.find((option) => option.value === destination) ?? NOTE_DESTINATION_OPTIONS[0];
  const selectedSourceName = (id: string): string =>
    sources.find((s) => s.id === id)?.name ?? 'Knowledge source';

  const clearError = () => {
    setError('');
    setErrorAuditRef('');
  };

  const applyCaughtError = (caught: unknown) => {
    if (caught instanceof NoteWriteRefusalError) {
      setError(caught.message);
      setErrorAuditRef(caught.details.auditRef ?? '');
      return;
    }
    setError(caught instanceof Error ? caught.message : 'Could not complete the note write. Try again.');
    setErrorAuditRef('');
  };

  const handlePropose = async (event: React.FormEvent) => {
    event.preventDefault();
    clearError();
    const validation = validateNoteDraft({
      sourceId: sourceId || null,
      destination,
      projectId,
      title,
      noteType,
      tagsText,
      content,
    });
    if (!validation.ok) {
      setError(validation.message);
      return;
    }
    setBusy(true);
    try {
      const proposal = await proposeNote({
        sourceId: sourceId || null,
        destination,
        projectId,
        title: validation.title,
        noteType,
        tags: validation.tags,
        content: validation.content,
      });
      setStep({ kind: 'preview', proposal, commitKey: newNoteCommitIdempotencyKey() });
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
      const refreshed = await previewNote({
        proposalId: step.proposal.proposalId,
        sourceId: step.proposal.sourceId || sourceId || null,
      });
      setStep({ kind: 'preview', proposal: refreshed, commitKey: newNoteCommitIdempotencyKey() });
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
      const receipt = await commitNote(
        {
          proposalId: step.proposal.proposalId,
          previewDigest: step.proposal.previewDigest,
          expectedRevision: step.proposal.expectedRevision,
          sourceId: step.proposal.sourceId || sourceId || null,
        },
        step.commitKey,
      );
      setStep({ kind: 'committed', receipt, title: title.trim() });
    } catch (caught) {
      applyCaughtError(caught);
    } finally {
      setBusy(false);
    }
  };

  const resetForAnother = () => {
    clearError();
    setTitle('');
    setTagsText('');
    setContent('');
    setStep({ kind: 'compose' });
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
            <p className="knowledge-note-editor-eyebrow">Governed note door</p>
            <h2 id={headingId}>
              {step.kind === 'compose' && 'New note'}
              {step.kind === 'preview' && 'Preview note and audience'}
              {step.kind === 'committed' && 'Note committed'}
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

        {step.kind === 'compose' && (
          <form className="knowledge-note-editor-form" onSubmit={handlePropose} noValidate>
            {writableSources.length > 1 && (
              <div className="knowledge-note-editor-field">
                <label htmlFor={sourceFieldId}>Knowledge source</label>
                <select
                  id={sourceFieldId}
                  value={sourceId}
                  onChange={(e) => setSourceId(e.target.value)}
                  disabled={busy}
                >
                  {writableSources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="knowledge-note-editor-field">
              <span className="knowledge-note-editor-label">Destination</span>
              <SegmentedControl<NoteDestinationKind>
                ariaLabel="Note destination"
                options={DESTINATION_SEGMENT_OPTIONS}
                value={destination}
                onChange={(next) => {
                  clearError();
                  setDestination(next);
                }}
              />
              <p className="knowledge-note-editor-hint">{activeDestination.hint}</p>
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

            <div className="knowledge-note-editor-field">
              <label htmlFor={titleFieldId}>Title</label>
              <input
                id={titleFieldId}
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={200}
                placeholder="Note title"
                disabled={busy}
                required
              />
            </div>

            <div className="knowledge-note-editor-row">
              <div className="knowledge-note-editor-field">
                <label htmlFor={typeFieldId}>Note type</label>
                <select
                  id={typeFieldId}
                  value={noteType}
                  onChange={(e) => setNoteType(e.target.value as EditorNoteType)}
                  disabled={busy}
                >
                  {EDITOR_NOTE_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="knowledge-note-editor-field">
                <label htmlFor={tagsFieldId}>Tags (optional)</label>
                <input
                  id={tagsFieldId}
                  type="text"
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  placeholder="decisions, architecture"
                  disabled={busy}
                />
              </div>
            </div>

            <div className="knowledge-note-editor-field">
              <label htmlFor={contentFieldId}>Body (Markdown)</label>
              <textarea
                id={contentFieldId}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="Write the note in Markdown…"
                disabled={busy}
                required
              />
              <p className="knowledge-note-editor-hint">
                The knowledge source generates frontmatter and verifies links before saving.
              </p>
            </div>

            <div className="knowledge-note-editor-actions">
              <Button variant="secondary" type="button" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" disabled={busy}>
                {busy ? 'Previewing…' : 'Preview note'}
              </Button>
            </div>
          </form>
        )}

        {step.kind === 'preview' && (
          <div className="knowledge-note-editor-preview">
            <section className="knowledge-note-editor-card" aria-label="Target and audience">
              <h3>Target and audience</h3>
              <dl className="knowledge-note-editor-facts">
                <dt>Destination</dt>
                <dd>{formatTargetDisplay(step.proposal.compartment, step.proposal.compartmentKind)}</dd>
                <dt>Source</dt>
                <dd>{selectedSourceName(step.proposal.sourceId || sourceId)}</dd>
                <dt>Proposal expires</dt>
                <dd>{step.proposal.expiresAt}</dd>
                <dt>Content SHA-256</dt>
                <dd className="knowledge-note-editor-mono">{step.proposal.contentSha256}</dd>
                <dt>Audit reference</dt>
                <dd className="knowledge-note-editor-mono">{step.proposal.auditRef}</dd>
              </dl>
              <ul className="knowledge-note-editor-audience">
                {formatAudienceLines(step.proposal.audience).map((line, index) => (
                  <li key={`${index}-${line}`}>{line}</li>
                ))}
              </ul>
            </section>

            <section className="knowledge-note-editor-field" aria-label="Rendered note preview">
              <span className="knowledge-note-editor-label">
                Rendered note ({step.proposal.byteLength} bytes)
              </span>
              <pre className="knowledge-note-editor-rendered">{step.proposal.renderedText}</pre>
            </section>

            <div className="knowledge-note-editor-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={busy}
                onClick={() => {
                  clearError();
                  setStep({ kind: 'compose' });
                }}
              >
                Back to edit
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
                {busy ? 'Saving…' : 'Commit note'}
              </Button>
            </div>
          </div>
        )}

        {step.kind === 'committed' && (
          <div className="knowledge-note-editor-committed">
            <div className="knowledge-note-editor-success" role="status">
              <h3>Note saved to the knowledge source</h3>
              <p>
                “{step.title}” was committed to {compartmentText(step.receipt.compartment)}.
              </p>
            </div>

            <dl className="knowledge-note-editor-facts">
              <dt>Compartment</dt>
              <dd>{compartmentText(step.receipt.compartment)}</dd>
              <dt>SHA-256</dt>
              <dd className="knowledge-note-editor-mono">{step.receipt.sha256}</dd>
              <dt>Committed at</dt>
              <dd>{step.receipt.committedAt}</dd>
              <dt>Audit reference</dt>
              <dd className="knowledge-note-editor-mono">{step.receipt.auditRef}</dd>
            </dl>

            <div className="knowledge-note-editor-actions">
              <Button variant="secondary" type="button" onClick={resetForAnother}>
                Write another
              </Button>
              {onOpenCommitted && step.receipt.handle && (
                <Button
                  variant="primary"
                  type="button"
                  onClick={() => {
                    onOpenCommitted({
                      handle: step.receipt.handle,
                      title: step.title,
                      sourceLabel: selectedSourceName(step.receipt.sourceId || sourceId),
                      ...(step.receipt.sourceId ? { sourceId: step.receipt.sourceId } : {}),
                    });
                    onClose();
                  }}
                >
                  Open note
                </Button>
              )}
              <Button variant="secondary" type="button" onClick={onClose}>
                Done
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
