import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { formatDateTime } from '../../utils/dateFormat';
import { isIntentionalAbort } from '../../utils/fetchAbort';
import type { KnowledgeReaderItem } from './KnowledgeReader';
import {
  compartmentText, emptyAnswerText, failureMessage, groupMatchView, matchView,
  type KnowledgeAnswer, type KnowledgeFailure, type KnowledgeHit, type KnowledgeSource,
} from './knowledgeModel';
import { cleanKnowledgeTitle, unwrapKnowledgeSentinels } from './knowledgeSentinels';
import {
  NOTE_TYPE_OPTIONS, appendNeighbourhoodPage, collectNoteCompartments,
  directionLabel, filterByCompartment, loadNoteNeighbourhood, noteTypeBadge,
  queryNotes, referenceCitation, referencePath, referenceProvenanceText,
  splitNeighbourhoodNodes,
  type NeighbourhoodNode, type NoteNeighbourhoodView, type NoteTypeFilter,
} from './knowledgeNotes';
import './KnowledgeNotes.css';

export interface KnowledgeNotesProps {
  sources: readonly KnowledgeSource[];
  onOpenReader: (item: KnowledgeReaderItem) => void;
  sourceLabel: (id: string) => string;
}

type ListState =
  | { status: 'loading' }
  | { status: 'failed'; failure: KnowledgeFailure }
  | { status: 'ready'; answer: KnowledgeAnswer };

type NeighbourhoodState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'failed'; failure: KnowledgeFailure }
  | { status: 'ready'; page: NoteNeighbourhoodView; loadingMore: boolean; moreFailure: KnowledgeFailure | null };

interface WalkStep {
  handle: string;
  title: string;
}

function NeighbourNodeRow({
  node,
  sourceName,
  onOpenReader,
  onExploreLinks,
}: {
  node: NeighbourhoodNode;
  sourceName: string;
  onOpenReader: (item: KnowledgeReaderItem) => void;
  onExploreLinks: (step: WalkStep) => void;
}) {
  const nodeTitle = cleanKnowledgeTitle(node.title);
  return (
    <li className="knowledge-notes-card">
      <div className="knowledge-notes-tags">
        {noteTypeBadge(node.category)} · {node.category} · {compartmentText(node.compartment)} · Depth {node.depth} · {directionLabel(node)}
      </div>
      <div>
        <button
          type="button"
          className="knowledge-notes-title"
          aria-haspopup="dialog"
          onClick={() => onOpenReader({ handle: node.handle, title: nodeTitle, sourceLabel: sourceName })}
        >
          {nodeTitle}
        </button>
      </div>
      <div className="knowledge-notes-card-foot">
        <span>Source: {sourceName}</span>
        <Button
          variant="secondary"
          size="compact"
          ariaLabel={`Explore links for ${nodeTitle}`}
          onClick={() => onExploreLinks({ handle: node.handle, title: node.title })}
        >
          Explore links
        </Button>
      </div>
    </li>
  );
}

/**
 * THE NOTES TAB (card 6f1e7d16, F14 line 4, slice D-5; notes design v1.2 §§2.3,
 * 3, 5, 6 ratified as E498; F14 design §3.6 ratified as E497).
 *
 * Shown only when at least one queryable source declares
 * `knowledgeSource.notes.neighbourhood === true`. Discovers Maps of Content
 * (MOCs) and authored notes (`relaybrain:note-<type>`), narrows displayed
 * results by source, note type and compartment, opens any note in the shared
 * `KnowledgeReader`, and walks its bounded neighbourhood (outbound links,
 * backlinks and readable Report/Task references with cited revision provenance)
 * through `GET /knowledge-contents/neighbourhood` with progressive loading and
 * zero disclosure of omitted or unreadable nodes.
 */
export function KnowledgeNotes({ sources, onOpenReader, sourceLabel }: KnowledgeNotesProps) {
  const [selectedSourceId, setSelectedSourceId] = useState<string>('all');
  const [noteType, setNoteType] = useState<NoteTypeFilter>('moc');
  const [queryInput, setQueryInput] = useState<string>('moc');
  const [submitted, setSubmitted] = useState<{ q: string; noteType: NoteTypeFilter; sourceId: string; attempt: number }>({
    q: 'moc',
    noteType: 'moc',
    sourceId: 'all',
    attempt: 0,
  });
  const [compartmentFilter, setCompartmentFilter] = useState<string>('all');
  const [listState, setListState] = useState<ListState>({ status: 'loading' });

  const [handleInput, setHandleInput] = useState<string>('');
  const [walkStack, setWalkStack] = useState<WalkStep[]>([]);
  const [depth, setDepth] = useState<1 | 2>(1);
  const [neighbourhoodState, setNeighbourhoodState] = useState<NeighbourhoodState>({ status: 'idle' });
  const [neighbourhoodAttempt, setNeighbourhoodAttempt] = useState<number>(0);
  const moreAbortRef = useRef<AbortController | null>(null);

  const activeSources = useMemo(
    () => (submitted.sourceId === 'all' ? sources : sources.filter((s) => s.id === submitted.sourceId)),
    [sources, submitted.sourceId],
  );

  useEffect(() => {
    if (activeSources.length === 0) return undefined;
    const controller = new AbortController();
    setListState({ status: 'loading' });
    (async () => {
      try {
        const outcome = await queryNotes({
          q: submitted.q,
          sources: activeSources,
          noteType: submitted.noteType,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!outcome.ok) {
          setListState({ status: 'failed', failure: outcome.failure });
          return;
        }
        setListState({ status: 'ready', answer: outcome.answer });
      } catch (caught) {
        if (!isIntentionalAbort(caught, controller.signal)) {
          setListState({ status: 'failed', failure: { kind: 'unavailable', text: 'The knowledge service is unavailable right now. Try again.', retry: true } });
        }
      }
    })();
    return () => controller.abort();
  }, [activeSources, submitted]);

  const activeWalkStep = walkStack.length > 0 ? walkStack[walkStack.length - 1] : null;

  useEffect(() => {
    moreAbortRef.current?.abort();
    moreAbortRef.current = null;
    if (!activeWalkStep) {
      setNeighbourhoodState({ status: 'idle' });
      return undefined;
    }
    const controller = new AbortController();
    setNeighbourhoodState({ status: 'loading' });
    (async () => {
      try {
        const outcome = await loadNoteNeighbourhood({
          handle: activeWalkStep.handle,
          depth,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!outcome.ok) {
          setNeighbourhoodState({ status: 'failed', failure: outcome.failure });
          return;
        }
        setNeighbourhoodState({ status: 'ready', page: outcome.page, loadingMore: false, moreFailure: null });
      } catch (caught) {
        if (!isIntentionalAbort(caught, controller.signal)) {
          setNeighbourhoodState({ status: 'failed', failure: { kind: 'unavailable', text: 'The knowledge service is unavailable right now. Try again.', retry: true } });
        }
      }
    })();
    return () => {
      controller.abort();
      moreAbortRef.current?.abort();
      moreAbortRef.current = null;
    };
  }, [activeWalkStep, depth, neighbourhoodAttempt]);

  const groups = listState.status === 'ready' ? listState.answer.groups : [];
  const currentNeighbourhood = neighbourhoodState.status === 'ready' ? neighbourhoodState.page : null;
  const compartments = useMemo(
    () => collectNoteCompartments(groups, currentNeighbourhood),
    [groups, currentNeighbourhood],
  );

  const changeSource = (nextSourceId: string) => {
    setSelectedSourceId(nextSourceId);
    setSubmitted((prev) => ({ ...prev, sourceId: nextSourceId, attempt: prev.attempt + 1 }));
  };

  const changeNoteType = (nextType: NoteTypeFilter) => {
    setNoteType(nextType);
    const defaultQueries = new Set(['moc', 'session', 'decision', 'architecture', 'howto', 'note']);
    const nextQuery = defaultQueries.has(queryInput.trim().toLowerCase()) || !queryInput.trim()
      ? (nextType === 'all' ? 'note' : nextType)
      : queryInput;
    setQueryInput(nextQuery);
    setSubmitted((prev) => ({ ...prev, q: nextQuery, noteType: nextType, attempt: prev.attempt + 1 }));
  };

  const submitSearch = (event: React.FormEvent) => {
    event.preventDefault();
    const nextQuery = queryInput.trim() || (noteType === 'all' ? 'note' : noteType);
    setSubmitted({ q: nextQuery, noteType, sourceId: selectedSourceId, attempt: submitted.attempt + 1 });
  };

  const startWalk = useCallback((step: WalkStep) => {
    setWalkStack([step]);
  }, []);

  const stepInto = useCallback((step: WalkStep) => {
    setWalkStack((prev) => (prev[prev.length - 1]?.handle === step.handle ? prev : [...prev, step]));
  }, []);

  const stepBack = useCallback(() => {
    setWalkStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  }, []);

  const submitHandle = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = handleInput.trim();
    if (!trimmed) return;
    setWalkStack([{ handle: trimmed, title: 'Selected note' }]);
  };

  const loadMoreNeighbours = useCallback(async () => {
    if (neighbourhoodState.status !== 'ready' || !neighbourhoodState.page.after || neighbourhoodState.loadingMore) return;
    const { page } = neighbourhoodState;
    const startHandle = page.start.handle;
    const afterCursor = page.after;
    moreAbortRef.current?.abort();
    const controller = new AbortController();
    moreAbortRef.current = controller;
    setNeighbourhoodState((prev) =>
      prev.status === 'ready' && prev.page.start.handle === startHandle
        ? { ...prev, loadingMore: true, moreFailure: null }
        : prev,
    );
    try {
      const outcome = await loadNoteNeighbourhood({
        handle: startHandle,
        depth,
        after: afterCursor,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!outcome.ok) {
        setNeighbourhoodState((prev) =>
          prev.status === 'ready' && prev.page.start.handle === startHandle
            ? { ...prev, loadingMore: false, moreFailure: outcome.failure }
            : prev,
        );
        return;
      }
      setNeighbourhoodState((prev) =>
        prev.status === 'ready' && prev.page.start.handle === startHandle
          ? {
              status: 'ready',
              page: appendNeighbourhoodPage(prev.page, outcome.page),
              loadingMore: false,
              moreFailure: null,
            }
          : prev,
      );
    } catch (caught) {
      if (!isIntentionalAbort(caught, controller.signal)) {
        setNeighbourhoodState((prev) =>
          prev.status === 'ready' && prev.page.start.handle === startHandle
            ? {
                ...prev,
                loadingMore: false,
                moreFailure: {
                  kind: 'unavailable',
                  text: 'The knowledge service is unavailable right now. Try again.',
                  retry: true,
                },
              }
            : prev,
        );
      }
    }
  }, [depth, neighbourhoodState]);

  const splitNodes = useMemo(
    () => (currentNeighbourhood ? splitNeighbourhoodNodes(currentNeighbourhood.nodes, compartmentFilter) : { outbound: [], backlinks: [] }),
    [currentNeighbourhood, compartmentFilter],
  );

  const visibleHitCount = useMemo(
    () => groups.reduce((sum, group) => sum + filterByCompartment(group.results, compartmentFilter).length, 0),
    [groups, compartmentFilter],
  );

  return (
    <section className="knowledge-notes" aria-labelledby="knowledge-notes-heading">
      <h2 id="knowledge-notes-heading">Notes</h2>
      <p className="knowledge-notes-intro">
        Maps of content (MOCs) and authored notes from sources that support bounded note neighbourhoods. A MOC&apos;s
        audience is the intersection of the notes it links; note bodies carry opaque link tokens and reveal targets only
        through the neighbourhood read under your current access.
      </p>

      <form className="knowledge-notes-controls" onSubmit={submitSearch} aria-label="Filter notes and maps of content">
        {sources.length > 1 && (
          <div className="knowledge-notes-field">
            <label htmlFor="knowledge-notes-source">Knowledge source</label>
            <Select id="knowledge-notes-source" value={selectedSourceId} onChange={(e) => changeSource(e.target.value)}>
              <option value="all">All note sources</option>
              {sources.map((source) => (
                <option key={source.id} value={source.id}>{source.name}</option>
              ))}
            </Select>
          </div>
        )}
        <div className="knowledge-notes-field">
          <label htmlFor="knowledge-notes-type">Note type</label>
          <Select id="knowledge-notes-type" value={noteType} onChange={(e) => changeNoteType(e.target.value as NoteTypeFilter)}>
            {NOTE_TYPE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </Select>
        </div>
        <div className="knowledge-notes-field">
          <label htmlFor="knowledge-notes-compartment">Compartment filter (display only)</label>
          <Select id="knowledge-notes-compartment" value={compartmentFilter} onChange={(e) => setCompartmentFilter(e.target.value)}>
            <option value="all">All compartments</option>
            {compartments.map((compartment) => (
              <option key={compartment.id} value={compartment.id}>{compartment.text}</option>
            ))}
          </Select>
        </div>
        <div className="knowledge-notes-field">
          <label htmlFor="knowledge-notes-query">Search notes</label>
          <input
            id="knowledge-notes-query"
            className="knowledge-notes-input"
            type="search"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
          />
        </div>
        <div className="knowledge-notes-actions">
          <Button type="submit" variant="primary" size="compact">Find notes</Button>
        </div>
      </form>

      <section aria-labelledby="knowledge-notes-list-heading">
        <h3 id="knowledge-notes-list-heading">
          {noteType === 'moc'
            ? 'Maps of content (MOCs)'
            : NOTE_TYPE_OPTIONS.find((opt) => opt.value === noteType)?.label ?? 'Notes'}
        </h3>
        {listState.status === 'loading' && (
          <p className="knowledge-notes-state" role="status">Loading notes…</p>
        )}
        {listState.status === 'failed' && (
          <div className="knowledge-notes-error" role="alert">
            <p>{failureMessage(listState.failure)}</p>
            {listState.failure.retry && (
              <Button
                variant="secondary"
                size="compact"
                onClick={() => setSubmitted((prev) => ({ ...prev, attempt: prev.attempt + 1 }))}
              >
                Retry
              </Button>
            )}
          </div>
        )}
        {listState.status === 'ready' && (
          <div className="knowledge-notes-groups">
            {visibleHitCount === 0 && (
              <p className="knowledge-notes-state" role="status">
                {compartmentFilter !== 'all'
                  ? 'No notes match the selected compartment filter.'
                  : emptyAnswerText(listState.answer.coverage)}
              </p>
            )}
            {groups.map((group, groupIndex) => {
              const label = sourceLabel(group.sourceId);
              const hits = filterByCompartment(group.results, compartmentFilter);
              const gm = groupMatchView({ results: hits, reading: group.reading });
              const readingParts = [gm.readAs, ...gm.rules, gm.rerankerNote, gm.hint].filter(Boolean);
              return (
                <section
                  className="knowledge-notes-group"
                  key={group.sourceId}
                  aria-labelledby={`knowledge-notes-group-${groupIndex}`}
                >
                  <h4 id={`knowledge-notes-group-${groupIndex}`}>{label}</h4>
                  {readingParts.length > 0 && (
                    <p className="knowledge-notes-meta">{readingParts.join(' · ')}</p>
                  )}
                  {hits.length === 0 ? (
                    <p className="knowledge-notes-meta">No matching authorized notes in this source.</p>
                  ) : (
                    <>
                      {gm.noStrongMatch && (
                        <p className="knowledge-notes-meta" role="status">No strong match</p>
                      )}
                      <ol className="knowledge-notes-list">
                        {hits.map((hit: KnowledgeHit, index: number) => {
                          const mv = matchView(hit, submitted.q);
                          const hitTitle = cleanKnowledgeTitle(hit.title);
                          const hitSnippet = unwrapKnowledgeSentinels(hit.snippet);
                          return (
                        <li className="knowledge-notes-card" key={`${hit.handle}-${index}`}>
                          <div className="knowledge-notes-tags">
                            {noteTypeBadge(hit.category)}
                            {hit.category ? ` · ${hit.category}` : ''} · {compartmentText(hit.compartment)}
                            {hit.updatedAt ? ` · Updated ${formatDateTime(hit.updatedAt, hit.updatedAt)}` : ''}
                          </div>
                          <div>
                            <button
                              type="button"
                              className="knowledge-notes-title"
                              aria-haspopup="dialog"
                              onClick={() => onOpenReader({ handle: hit.handle, title: hitTitle, sourceLabel: label })}
                            >
                              {hitTitle}
                            </button>
                          </div>
                          {hitSnippet && <p className="knowledge-notes-snippet">{hitSnippet}</p>}
                          <div className="knowledge-notes-meta">{[mv.summary, ...mv.rules].join(' · ')}</div>
                          <div className="knowledge-notes-card-foot">
                            <span>Source: {label} · Rank {index + 1}</span>
                            <Button
                              variant="secondary"
                              size="compact"
                              ariaLabel={`Explore links for ${hitTitle}`}
                              onClick={() => startWalk({ handle: hit.handle, title: hit.title })}
                            >
                              Explore links
                            </Button>
                          </div>
                        </li>
                          );
                        })}
                      </ol>
                    </>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </section>

      <section className="knowledge-notes-neighbourhood" aria-labelledby="knowledge-neighbourhood-heading">
        <div className="knowledge-notes-neighbourhood-head">
          <h3 id="knowledge-neighbourhood-heading">Note neighbourhood (outbound links, backlinks and references)</h3>
          <div className="knowledge-notes-field">
            <label htmlFor="knowledge-notes-depth">Neighbourhood depth</label>
            <Select
              id="knowledge-notes-depth"
              value={String(depth)}
              onChange={(e) => setDepth(Number(e.target.value) === 2 ? 2 : 1)}
            >
              <option value="1">Depth 1 (direct links and backlinks)</option>
              <option value="2">Depth 2 (up to 2 hops)</option>
            </Select>
          </div>
        </div>

        <form className="knowledge-notes-controls" onSubmit={submitHandle} aria-label="Inspect a note handle">
          <div className="knowledge-notes-field">
            <label htmlFor="knowledge-notes-handle">Sealed note handle</label>
            <input
              id="knowledge-notes-handle"
              className="knowledge-notes-input"
              value={handleInput}
              placeholder="Paste a sealed handle from search or a commit receipt…"
              onChange={(e) => setHandleInput(e.target.value)}
            />
          </div>
          <div className="knowledge-notes-actions">
            <Button type="submit" variant="secondary" size="compact">Explore handle</Button>
            {walkStack.length > 0 && (
              <Button variant="secondary" size="compact" onClick={() => setWalkStack([])}>
                Clear neighbourhood
              </Button>
            )}
          </div>
        </form>

        {walkStack.length > 1 && (
          <nav className="knowledge-notes-trail" aria-label="Neighbourhood walk trail">
            <ol className="knowledge-notes-trail-list">
              {walkStack.map((step, index) => {
                const isCurrent = index === walkStack.length - 1;
                const stepTitle = cleanKnowledgeTitle(step.title);
                return (
                  <li
                    key={`${step.handle}-${index}`}
                    aria-current={isCurrent ? 'step' : undefined}
                  >
                    {index === 0 ? `Walked: ${stepTitle}` : `→ ${stepTitle}`}
                  </li>
                );
              })}
            </ol>
            <Button
              variant="secondary"
              size="compact"
              onClick={stepBack}
            >
              {`Back to ${cleanKnowledgeTitle(walkStack[walkStack.length - 2].title)}`}
            </Button>
          </nav>
        )}

        {neighbourhoodState.status === 'idle' && (
          <p className="knowledge-notes-state">
            Choose &ldquo;Explore links&rdquo; on any MOC or note above, or enter a sealed handle, to inspect its
            outbound links, backlinks and cited Report or Task revisions.
          </p>
        )}

        {neighbourhoodState.status === 'loading' && (
          <p className="knowledge-notes-state" role="status">Reading the note&apos;s bounded neighbourhood…</p>
        )}

        {neighbourhoodState.status === 'failed' && (
          <div className="knowledge-notes-error" role="alert">
            <p>{neighbourhoodState.failure.text}</p>
            {neighbourhoodState.failure.auditRef && (
              <p className="knowledge-notes-meta">Audit reference: {neighbourhoodState.failure.auditRef}</p>
            )}
            {neighbourhoodState.failure.retry && (
              <Button
                variant="secondary"
                size="compact"
                onClick={() => setNeighbourhoodAttempt((n) => n + 1)}
              >
                Retry
              </Button>
            )}
          </div>
        )}

        {neighbourhoodState.status === 'ready' && currentNeighbourhood && (
          <div>
            <div className="knowledge-notes-start">
              <div className="knowledge-notes-tags">
                Start note · {noteTypeBadge(currentNeighbourhood.start.category)} · {currentNeighbourhood.start.category} · {compartmentText(currentNeighbourhood.start.compartment)}
              </div>
              <div>
                <button
                  type="button"
                  className="knowledge-notes-title"
                  aria-haspopup="dialog"
                  onClick={() =>
                    onOpenReader({
                      handle: currentNeighbourhood.start.handle,
                      title: cleanKnowledgeTitle(currentNeighbourhood.start.title),
                      sourceLabel: sourceLabel(currentNeighbourhood.sourceId),
                    })
                  }
                >
                  {cleanKnowledgeTitle(currentNeighbourhood.start.title)}
                </button>
              </div>
              <p className="knowledge-notes-meta">
                Source: {sourceLabel(currentNeighbourhood.sourceId)}
                {currentNeighbourhood.auditRef ? ` · Audit reference: ${currentNeighbourhood.auditRef}` : ''}
              </p>
              {currentNeighbourhood.retrieval?.status === 'partial' && (
                <p className="knowledge-notes-meta" role="status">
                  Partial read: {currentNeighbourhood.retrieval.reasons.join(', ')}
                </p>
              )}
            </div>

            <section className="knowledge-notes-section" aria-labelledby="knowledge-notes-outbound-heading">
              <h4 id="knowledge-notes-outbound-heading">Outbound links</h4>
              {splitNodes.outbound.length === 0 ? (
                <p className="knowledge-notes-meta">No readable outbound note links in this scope.</p>
              ) : (
                <ol className="knowledge-notes-list">
                  {splitNodes.outbound.map((node) => (
                    <NeighbourNodeRow
                      key={`out-${node.handle}`}
                      node={node}
                      sourceName={sourceLabel(currentNeighbourhood.sourceId)}
                      onOpenReader={onOpenReader}
                      onExploreLinks={stepInto}
                    />
                  ))}
                </ol>
              )}
            </section>

            <section className="knowledge-notes-section" aria-labelledby="knowledge-notes-backlinks-heading">
              <h4 id="knowledge-notes-backlinks-heading">Backlinks</h4>
              {splitNodes.backlinks.length === 0 ? (
                <p className="knowledge-notes-meta">No readable backlinks in this scope.</p>
              ) : (
                <ol className="knowledge-notes-list">
                  {splitNodes.backlinks.map((node) => (
                    <NeighbourNodeRow
                      key={`back-${node.handle}`}
                      node={node}
                      sourceName={sourceLabel(currentNeighbourhood.sourceId)}
                      onOpenReader={onOpenReader}
                      onExploreLinks={stepInto}
                    />
                  ))}
                </ol>
              )}
            </section>

            {currentNeighbourhood.truncated && currentNeighbourhood.after && (
              <div className="knowledge-notes-more">
                <span className="knowledge-notes-meta">More readable neighbours are available.</span>
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={neighbourhoodState.loadingMore}
                  onClick={() => { void loadMoreNeighbours(); }}
                >
                  {neighbourhoodState.loadingMore ? 'Loading next page…' : 'Load next page'}
                </Button>
              </div>
            )}

            {neighbourhoodState.moreFailure && (
              <div className="knowledge-notes-error" role="alert">
                <p>{failureMessage(neighbourhoodState.moreFailure)}</p>
              </div>
            )}

            <section className="knowledge-notes-section" aria-labelledby="knowledge-notes-refs-heading">
              <h4 id="knowledge-notes-refs-heading">Referenced Reports and Tasks</h4>
              {currentNeighbourhood.start.references.length === 0 ? (
                <p className="knowledge-notes-meta">No readable Report or Task links on this note.</p>
              ) : (
                <ul className="knowledge-notes-refs">
                  {currentNeighbourhood.start.references.map((ref) => {
                    const path = referencePath(ref);
                    const label = ref.kind === 'report' ? `Report ${ref.id}` : `Task ${ref.id}`;
                    return (
                      <li className="knowledge-notes-ref" key={`${ref.kind}:${ref.id}:${ref.revision}`}>
                        <div>
                          {path ? <Link to={path}>{label}</Link> : <span>{label}</span>}
                          {' · '}
                          <span>{referenceProvenanceText(ref)}</span>
                        </div>
                        <code className="knowledge-notes-code">{referenceCitation(ref)}</code>
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="knowledge-notes-meta">
                Unreadable Report and Task links are omitted by the core with no marker or count.
              </p>
            </section>
          </div>
        )}
      </section>
    </section>
  );
}
