import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Compass, FileText, GitBranch, Info, Layers, RefreshCw, X } from 'lucide-react';
import { Button } from '../Button';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { knowledgeReadPath } from './knowledgeRead';
import {
  detectImportEvents,
  formatCount,
  loadOwnContentStatistics,
  loadUnlinkedItems,
  normalizeGrowthSeries,
  type KnowledgeGrowthSeries,
  type OwnReadableStats,
  type UnlinkedItemEntry,
  type UnlinkedReasonBreakdown,
} from './knowledgeOverview';

export interface KnowledgeUnlinkedDialogProps {
  sourceId: string;
  sourceName: string;
  audience: 'estate' | 'own';
  estateCount: number | null;
  estateNotesCount?: number | null;
  estateDocumentsCount?: number | null;
  ownReadable?: OwnReadableStats | null;
  estateGrowth?: KnowledgeGrowthSeries | null;
  estateByNoteType?: Record<string, number> | null;
  graphPredicateVersion?: string;
  onClose: () => void;
  onOpenBrowseNotes?: (sourceId: string, show?: 'moc' | 'all') => void;
}

type BreakdownTab = 'project' | 'type' | 'date' | 'source';

const BREAKDOWN_OPTIONS: Array<SegmentedOption<BreakdownTab>> = [
  { value: 'project', label: 'Project' },
  { value: 'type', label: 'Note & doc type' },
  { value: 'date', label: 'Import date' },
  { value: 'source', label: 'Source' },
];

const ORDER_OPTIONS: Array<SegmentedOption<'title' | 'path'>> = [
  { value: 'title', label: 'Title' },
  { value: 'path', label: 'Path' },
];

type ListState =
  | { status: 'loading' }
  | {
    status: 'ready';
    notes: UnlinkedItemEntry[];
    truncated: boolean;
    after?: string;
    loadingMore: boolean;
    totalCount?: number;
    notesCount?: number;
    documentsCount?: number;
    graphPredicateVersion?: string;
    reasonBreakdown?: UnlinkedReasonBreakdown;
    partial: boolean;
    partialReasons: string[];
    loadMoreError?: string;
  }
  | {
    status: 'unavailable';
    code: 'not_supported' | 'not_available_yet' | 'cursor_limit' | 'refused' | 'unavailable' | 'failed';
    message: string;
  };

export function KnowledgeUnlinkedDialog({
  sourceId,
  sourceName,
  audience,
  estateCount,
  estateNotesCount,
  estateDocumentsCount,
  ownReadable: initialOwnReadable,
  estateGrowth,
  estateByNoteType,
  graphPredicateVersion,
  onClose,
  onOpenBrowseNotes,
}: KnowledgeUnlinkedDialogProps) {
  const [order, setOrder] = useState<'title' | 'path'>('title');
  const [compartmentFilter, setCompartmentFilter] = useState<{ id: string; label: string } | null>(null);
  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('project');
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ListState>({ status: 'loading' });
  const [ownStats, setOwnStats] = useState<{
    loading: boolean;
    loaded: boolean;
    readable: OwnReadableStats | null;
  }>({
    loading: audience === 'estate',
    loaded: audience === 'own',
    readable: initialOwnReadable ?? null,
  });

  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (audience === 'own') {
      setOwnStats({ loading: false, loaded: true, readable: initialOwnReadable ?? null });
      return undefined;
    }
    let live = true;
    setOwnStats((prev) => ({ ...prev, loading: true }));
    void loadOwnContentStatistics(sourceId).then((res) => {
      if (!live) return;
      if (res.ok) {
        setOwnStats({ loading: false, loaded: true, readable: res.readable });
      } else {
        setOwnStats({ loading: false, loaded: true, readable: null });
      }
    });
    return () => { live = false; };
  }, [sourceId, audience, initialOwnReadable]);

  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    void loadUnlinkedItems({
      sourceId,
      ...(compartmentFilter ? { compartment: compartmentFilter.id } : {}),
      ...(typeFilter ? { type: typeFilter } : {}),
      order,
    }).then((res) => {
      if (!live) return;
      if (res.ok) {
        setState({
          status: 'ready',
          notes: res.notes,
          truncated: res.truncated,
          after: res.after,
          loadingMore: false,
          totalCount: res.totalCount,
          notesCount: res.notesCount,
          documentsCount: res.documentsCount,
          graphPredicateVersion: res.graphPredicateVersion,
          reasonBreakdown: res.reasonBreakdown,
          partial: res.partial,
          partialReasons: res.partialReasons,
        });
      } else {
        setState({ status: 'unavailable', code: res.code, message: res.message });
      }
    });
    return () => { live = false; };
  }, [sourceId, compartmentFilter, typeFilter, order, attempt]);

  const loadMore = useCallback(() => {
    if (state.status !== 'ready' || !state.truncated || !state.after || state.loadingMore) return;
    const cursor = state.after;
    setState((prev) => (prev.status === 'ready' ? { ...prev, loadingMore: true, loadMoreError: undefined } : prev));
    void loadUnlinkedItems({
      sourceId,
      ...(compartmentFilter ? { compartment: compartmentFilter.id } : {}),
      ...(typeFilter ? { type: typeFilter } : {}),
      order,
      after: cursor,
    }).then((res) => {
      setState((prev) => {
        if (prev.status !== 'ready') return prev;
        if (res.ok) {
          const seen = new Set(prev.notes.map((n) => n.handle));
          const appended = res.notes.filter((n) => !seen.has(n.handle));
          return {
            ...prev,
            notes: [...prev.notes, ...appended],
            truncated: res.truncated,
            after: res.after,
            loadingMore: false,
            totalCount: res.totalCount ?? prev.totalCount,
            notesCount: res.notesCount ?? prev.notesCount,
            documentsCount: res.documentsCount ?? prev.documentsCount,
            partial: prev.partial || res.partial,
            partialReasons: [...new Set([...prev.partialReasons, ...res.partialReasons])],
          };
        }
        return { ...prev, loadingMore: false, loadMoreError: res.message };
      });
    });
  }, [state, sourceId, compartmentFilter, typeFilter, order]);

  const activeGrowth = useMemo(() => {
    const raw = ownStats.readable?.growth ?? estateGrowth ?? null;
    return raw ? normalizeGrowthSeries(raw) : null;
  }, [ownStats.readable?.growth, estateGrowth]);

  const importEvents = useMemo(
    () => (activeGrowth ? detectImportEvents(activeGrowth.buckets, activeGrowth.priorBaselineTotal) : []),
    [activeGrowth],
  );

  const projectRows = useMemo(
    () => activeGrowth?.facets?.compartments ?? [],
    [activeGrowth],
  );

  const typeRows = useMemo(() => {
    if (activeGrowth?.facets?.noteTypes?.length) return activeGrowth.facets.noteTypes;
    const map = ownStats.readable?.byNoteType ?? estateByNoteType;
    if (!map) return [];
    return Object.entries(map)
      .map(([key, count]) => ({ key, label: key, count }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  }, [activeGrowth, ownStats.readable?.byNoteType, estateByNoteType]);

  const readerCount = state.status === 'ready' && typeof state.totalCount === 'number'
    ? state.totalCount
    : (ownStats.readable ? ownStats.readable.orphans : null);

  const activePredicateVersion = (state.status === 'ready' ? state.graphPredicateVersion : undefined)
    ?? ownStats.readable?.graphPredicateVersion
    ?? graphPredicateVersion;

  const reasonBreakdown = state.status === 'ready' ? state.reasonBreakdown : undefined;

  const hasFilters = Boolean(compartmentFilter || typeFilter);

  const readerCountLabel = readerCount !== null
    ? `${formatCount(readerCount)} readable`
    : audience === 'estate' && ownStats.loading
      ? 'Checking readable scope…'
      : 'Readable scope';

  const estateTotalLive = typeof estateNotesCount === 'number' && typeof estateDocumentsCount === 'number'
    ? estateNotesCount + estateDocumentsCount
    : null;

  return (
    <div
      className="knowledge-overview-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="knowledge-overview-modal knowledge-overview-modal--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ko-orphans-dialog-title"
      >
        <div className="knowledge-overview-modal-head">
          <div>
            <h3 id="ko-orphans-dialog-title" className="knowledge-overview-modal-title">
              {audience === 'own' && readerCount !== null
                ? `Unlinked items (${formatCount(readerCount)})`
                : estateCount !== null
                  ? `Unlinked items (${formatCount(estateCount)} estate)`
                  : 'Unlinked items'}
            </h3>
            <p className="knowledge-overview-card-note">
              {`Live records (notes and eligible documents) in ${sourceName} with no resolved incoming or outgoing note link to a different live record.`}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="knowledge-overview-modal-close"
            aria-label="Close unlinked items dialog"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="knowledge-overview-modal-body knowledge-overview-unlinked-body">
          <section className="knowledge-overview-unlinked-scope" aria-label="Scope and connectivity predicate">
            <div className="knowledge-overview-unlinked-counts">
              <div className="knowledge-overview-unlinked-stat">
                <span className="knowledge-overview-unlinked-stat-label">Your readable unlinked count</span>
                <strong className="knowledge-overview-unlinked-stat-value">{readerCountLabel}</strong>
                {state.status === 'ready' && (typeof state.notesCount === 'number' || typeof state.documentsCount === 'number') ? (
                  <span className="knowledge-overview-card-note">
                    {`${formatCount(state.notesCount)} notes · ${formatCount(state.documentsCount)} documents`}
                  </span>
                ) : ownStats.readable ? (
                  <span className="knowledge-overview-card-note">
                    {`Across ${formatCount(ownStats.readable.notes)} readable items (${formatCount(ownStats.readable.documents)} documents)`}
                  </span>
                ) : null}
              </div>

              {audience === 'estate' && estateCount !== null ? (
                <div className="knowledge-overview-unlinked-stat knowledge-overview-unlinked-stat--estate">
                  <span className="knowledge-overview-unlinked-stat-label">Estate aggregate (all compartments)</span>
                  <strong className="knowledge-overview-unlinked-stat-value">{`${formatCount(estateCount)} unlinked`}</strong>
                  <span className="knowledge-overview-card-note">
                    {estateTotalLive !== null
                      ? `${formatCount(estateNotesCount)} notes + ${formatCount(estateDocumentsCount)} documents = ${formatCount(estateTotalLive)} live records`
                      : 'Includes notes and live documents across active compartments'}
                  </span>
                </div>
              ) : null}
            </div>

            {audience === 'estate' ? (
              <p className="knowledge-overview-card-note">
                <Info size={16} className="knowledge-overview-inline-icon" aria-hidden="true" />
                {' Your readable list only returns records in compartments your current credentials may read. Never infer that a smaller readable list means the rest of the estate is linked or empty.'}
              </p>
            ) : null}

            <div className="knowledge-overview-unlinked-rules">
              <span><strong>Predicate{activePredicateVersion ? ` (${activePredicateVersion})` : ''}:</strong> live record with zero resolved incoming or outgoing note links to another live record.</span>
              <span><strong>Excluded edges:</strong> self-links, dangling/missing targets, stale revisions, and links into hidden or unreadable compartments never connect an item in your scope.</span>
              <span><strong>Not graph links:</strong> project assignment, vector/keyword search indexing, and plain Report or Task text citations do not establish graph connectivity.</span>
            </div>
          </section>

          <section className="knowledge-overview-unlinked-reasons" aria-label="Aggregate reasons">
            <h4 className="knowledge-overview-section-subtitle">Why items appear unlinked</h4>
            <ul className="knowledge-overview-reason-grid">
              <li className="knowledge-overview-reason-chip">
                <strong>Genuine standalone notes</strong>
                <span>{reasonBreakdown?.standalone !== undefined ? formatCount(reasonBreakdown.standalone) : 'Intentionally standalone; still searchable'}</span>
              </li>
              <li className="knowledge-overview-reason-chip">
                <strong>Unresolved references</strong>
                <span>{reasonBreakdown?.unresolvedReferences !== undefined ? formatCount(reasonBreakdown.unresolvedReferences) : 'Dangling, self-only, or text citations'}</span>
              </li>
              <li className="knowledge-overview-reason-chip">
                <strong>Unavailable targets</strong>
                <span>{reasonBreakdown?.unavailableTargets !== undefined ? formatCount(reasonBreakdown.unavailableTargets) : 'Deleted, paused, or restricted targets'}</span>
              </li>
              <li className="knowledge-overview-reason-chip">
                <strong>Unlinked imports</strong>
                <span>
                  {reasonBreakdown?.unlinkedImports !== undefined
                    ? formatCount(reasonBreakdown.unlinkedImports)
                    : importEvents.length > 0
                      ? `${importEvents.length} bulk cohort${importEvents.length === 1 ? '' : 's'} detected`
                      : 'Imported without graph edges'}
                </span>
              </li>
              <li className="knowledge-overview-reason-chip">
                <strong>Reports awaiting publication</strong>
                <span>Board-to-RelayBrain sync is Off (Task 778bb8e5)</span>
              </li>
            </ul>
          </section>

          <section className="knowledge-overview-unlinked-breakdowns" aria-label="Authorized breakdowns">
            <div className="knowledge-overview-unlinked-toolbar">
              <h4 className="knowledge-overview-section-subtitle">Authorized breakdowns</h4>
              <SegmentedControl<BreakdownTab>
                ariaLabel="Unlinked breakdown dimension"
                options={BREAKDOWN_OPTIONS}
                value={breakdownTab}
                onChange={setBreakdownTab}
              />
            </div>

            {breakdownTab === 'project' ? (
              projectRows.length > 0 ? (
                <div className="knowledge-overview-breakdown-chips" role="group" aria-label="Filter by project or compartment">
                  {projectRows.slice(0, 12).map((row) => {
                    const rowId = row.id ?? row.key;
                    const active = compartmentFilter?.id === rowId;
                    return (
                      <button
                        key={row.key}
                        type="button"
                        className={active ? 'knowledge-overview-filter-clear' : 'knowledge-overview-showall-btn'}
                        onClick={() => setCompartmentFilter(active ? null : { id: rowId, label: row.label })}
                      >
                        <span>{row.label}</span>
                        <span>{` (${formatCount(row.count)})`}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="knowledge-overview-card-note">No project or compartment breakdown returned for this view.</p>
              )
            ) : null}

            {breakdownTab === 'type' ? (
              typeRows.length > 0 ? (
                <div className="knowledge-overview-breakdown-chips" role="group" aria-label="Filter by note or document type">
                  {typeRows.slice(0, 16).map((row) => {
                    const active = typeFilter === row.key;
                    const isDoc = row.key === 'document' || row.key === 'document-import';
                    return (
                      <button
                        key={row.key}
                        type="button"
                        className={active ? 'knowledge-overview-filter-clear' : 'knowledge-overview-showall-btn'}
                        onClick={() => setTypeFilter(active ? null : row.key)}
                      >
                        <span>{isDoc ? `${row.label} [doc]` : row.label}</span>
                        <span>{` (${formatCount(row.count)})`}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="knowledge-overview-card-note">No document or note type breakdown returned for this view.</p>
              )
            ) : null}

            {breakdownTab === 'date' ? (
              activeGrowth && activeGrowth.buckets.length > 0 ? (
                <div className="knowledge-overview-date-breakdown">
                  {importEvents.length > 0 ? (
                    <p className="knowledge-overview-card-note">
                      {`Bulk import cohorts detected: ${importEvents.map((ev) => `${ev.bucketStart} (+${formatCount(ev.added)})`).join(', ')}. Cohort size shows authorized additions on that UTC date, not assumed unlinked cause per item.`}
                    </p>
                  ) : null}
                  <ul className="knowledge-overview-date-list">
                    {activeGrowth.buckets.filter((b) => b.newTotal > 0).slice(-8).reverse().map((b) => (
                      <li key={b.bucketStart} className="knowledge-overview-date-row">
                        <span>{b.bucketStart}</span>
                        <span>{`+${formatCount(b.newNotes)} notes · +${formatCount(b.newDocuments)} docs`}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="knowledge-overview-card-note">No import-date time series returned for this scope.</p>
              )
            ) : null}

            {breakdownTab === 'source' ? (
              <p className="knowledge-overview-card-note">
                {`Active source: ${sourceName} (${audience === 'estate' ? 'Estate aggregate + your readable filter' : 'Your readable scope'}). Board objects use separate SQL search indexing and stay on the Board until Task 778bb8e5 enables publication.`}
              </p>
            ) : null}
          </section>

          <section className="knowledge-overview-unlinked-list-section" aria-label="Server-filtered unlinked items">
            <div className="knowledge-overview-unlinked-toolbar">
              <div className="knowledge-overview-growth-title-group">
                <GitBranch size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                <h4 className="knowledge-overview-section-subtitle">Unlinked items list</h4>
                {compartmentFilter ? (
                  <button
                    type="button"
                    className="knowledge-overview-filter-clear"
                    onClick={() => setCompartmentFilter(null)}
                  >
                    <span>{`Project: ${compartmentFilter.label}`}</span>
                    <X size={16} aria-hidden="true" />
                  </button>
                ) : null}
                {typeFilter ? (
                  <button
                    type="button"
                    className="knowledge-overview-filter-clear"
                    onClick={() => setTypeFilter(null)}
                  >
                    <span>{`Type: ${typeFilter}`}</span>
                    <X size={16} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="knowledge-overview-actions">
                <SegmentedControl<'title' | 'path'>
                  ariaLabel="Sort unlinked items"
                  options={ORDER_OPTIONS}
                  value={order}
                  onChange={setOrder}
                />
                <Button
                  variant="secondary"
                  size="compact"
                  icon={<RefreshCw size={16} aria-hidden="true" />}
                  onClick={() => setAttempt((n) => n + 1)}
                >
                  Refresh
                </Button>
              </div>
            </div>

            {state.status === 'loading' ? (
              <p role="status" className="knowledge-overview-card-note">
                Loading server-filtered unlinked items…
              </p>
            ) : state.status === 'unavailable' ? (
              <div className="knowledge-overview-unlinked-empty" role="status">
                <AlertTriangle size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
                <div>
                  <p className="knowledge-overview-card-note">
                    {state.message}
                  </p>
                  <p className="knowledge-overview-card-note">
                    Use Guided MOC Review or Notes Browse below to inspect Maps of Content and link related records safely (no bulk edits or auto-linking).
                  </p>
                </div>
              </div>
            ) : state.notes.length === 0 ? (
              <p className="knowledge-overview-card-note">
                {hasFilters
                  ? 'No readable unlinked items match the active project or type filter.'
                  : 'No readable unlinked items remain in your current scope.'}
              </p>
            ) : (
              <>
                <p className="knowledge-overview-card-note">
                  {typeof state.totalCount === 'number'
                    ? `Showing ${formatCount(state.notes.length)} of ${formatCount(state.totalCount)} readable unlinked items${state.partial ? ' (partial retrieval)' : ''}.`
                    : `Showing ${formatCount(state.notes.length)} readable unlinked items${state.truncated ? ' (more available)' : ''}.`}
                </p>
                {state.partial ? (
                  <p role="status" className="knowledge-overview-card-note">
                    {`Partial answer (${state.partialReasons.join(', ') || 'scope or deadline'}): some rows may have been omitted without disclosure.`}
                  </p>
                ) : null}
                <ul className="knowledge-overview-orphan-list" aria-label="Unlinked items list">
                  {state.notes.map((note) => (
                    <li key={note.handle} className="knowledge-overview-orphan-item">
                      <div className="knowledge-overview-orphan-row">
                        <Link
                          to={knowledgeReadPath(sourceId, note.handle)}
                          className="knowledge-overview-orphan-link"
                          onClick={onClose}
                        >
                          {note.title}
                        </Link>
                        <div className="knowledge-overview-actions">
                          <span className="knowledge-overview-scope-badge">
                            {note.recordKind === 'document' ? (
                              <>
                                <FileText size={16} aria-hidden="true" />
                                {' Document'}
                              </>
                            ) : (
                              <>
                                <Layers size={16} aria-hidden="true" />
                                {note.noteType ? ` ${note.noteType}` : ' Note'}
                              </>
                            )}
                          </span>
                          <span className="knowledge-overview-scope-badge">{note.compartmentLabel}</span>
                        </div>
                      </div>
                      {note.snippet ? (
                        <p className="knowledge-overview-orphan-snippet">{note.snippet}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {state.loadMoreError ? (
                  <p role="alert" className="knowledge-overview-card-note">{state.loadMoreError}</p>
                ) : null}
                {state.truncated && state.after ? (
                  <div className="knowledge-overview-unlinked-more">
                    <Button
                      variant="secondary"
                      size="compact"
                      disabled={state.loadingMore}
                      onClick={loadMore}
                    >
                      {state.loadingMore ? 'Loading more…' : 'Load more unlinked items'}
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </div>

        <div className="knowledge-overview-modal-foot">
          {onOpenBrowseNotes ? (
            <>
              <Button
                variant="secondary"
                size="compact"
                icon={<Compass size={16} aria-hidden="true" />}
                onClick={() => {
                  onClose();
                  onOpenBrowseNotes(sourceId, 'moc');
                }}
              >
                Guided MOC review
              </Button>
              <Button
                variant="secondary"
                size="compact"
                onClick={() => {
                  onClose();
                  onOpenBrowseNotes(sourceId);
                }}
              >
                Browse notes
              </Button>
            </>
          ) : null}
          <Button variant="primary" size="compact" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
