import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { LINK_INDEX_PENDING_TEXT, compartmentLabel, failureMessage, type KnowledgeFailure, type KnowledgeSource } from './knowledgeModel';
import { cleanKnowledgePreviewSnippet, cleanKnowledgeTitle } from './knowledgeSentinels';
import { knowledgeReadPath } from './knowledgeRead';
import { OpenInGraphLink } from './OpenInGraphLink';
import { sourceDeclaresGraph } from './knowledgeGraph';
import {
  BROWSE_AUTO_PAGE_CEILING, BROWSE_EMPTY_TEXT, BROWSE_MORE_FAILED_TEXT, BROWSE_ORDER_OPTIONS, BROWSE_PARTIAL_TEXT,
  BROWSE_SHOW_OPTIONS, BROWSE_STALLED_TEXT, appendBrowsePage, browseAreas, loadNoteList,
  type BrowseOrder, type BrowsePage, type BrowseShow,
} from './knowledgeBrowse';
import {
  clearKnowledgeSessionCacheEntry, formatRestoredTime, isValidPrincipalId, readKnowledgeSessionCache,
  updateKnowledgeSessionScrollY, writeKnowledgeSessionCache,
} from './knowledgeSessionCache';
import './KnowledgeBrowse.css';

/** KV-8: the list's choices, as the Knowledge page carries them in its address. */
export interface BrowseFilters {
  sourceId: string;
  show: BrowseShow;
  area: string;
  order: BrowseOrder;
}

export interface KnowledgeBrowseProps {
  /** The caller's sources that declare the note list read. */
  sources: readonly KnowledgeSource[];
  /** KV-8: choices to start from (read from the page address; each is checked here, an unknown one is ignored). */
  initial?: Partial<Record<keyof BrowseFilters, string>>;
  /** KV-8: called with the list's choices whenever they change. */
  onFiltersChange?: (filters: BrowseFilters) => void;
  /** KV-8: the router state every note link carries (the view it was opened from). */
  linkState?: unknown;
  /** KV-UX2: resolved principal id for per-principal sessionStorage cache & opened-note indicator. */
  principalId?: string | null;
  /** KV-UX2: handles opened in the current principal session. */
  openedHandles?: ReadonlySet<string>;
  /** KV-UX2: called when a note link is opened so the page records the handle and scroll position. */
  onOpenHandle?: (handle: string) => void;
}

const isBrowseShow = (value: unknown): value is BrowseShow => BROWSE_SHOW_OPTIONS.some((option) => option.value === value);
const isBrowseOrder = (value: unknown): value is BrowseOrder => BROWSE_ORDER_OPTIONS.some((option) => option.value === value);

/**
 * The list's state. `moreFailed`: the last next-page read failed (the pages
 * already read stay; only a click retries). `stalled`: the source answered a
 * cursor this list had already read, so the walk stopped rather than loop.
 */
type BrowseState =
  | { status: 'loading' }
  | { status: 'failed'; failure: KnowledgeFailure }
  | { status: 'notYet' }
  | { status: 'ready'; page: BrowsePage; loadingMore: boolean; moreFailed?: boolean; stalled?: boolean };

/** One list's walk through its pages (the reader's rule from link browsing, KV-6). */
interface BrowseWalk {
  /** Every cursor the source has given this list: one given again is a loop, so no cursor is read twice. */
  seen: Set<string>;
  autoReads: number;
  /** A failure or a loop: from here only a click reads. */
  blocked: boolean;
  inFlight: AbortController | null;
}
const newWalk = (): BrowseWalk => ({ seen: new Set(), autoReads: 0, blocked: false, inFlight: null });

/**
 * NOTES AND MAP-OF-CONTENT BROWSE (knowledge views design v5 §12, slice S4, as
 * amended by v6 items a, d, e and g).
 *
 * The notes of a source that declares the list read, as the source releases
 * them to this reader through `GET /knowledge-notes`: maps of content first,
 * then topic hubs or every note, in one area or all, by title or path, 24 per
 * page. Each title opens the note's own page in the full-page reader, so a map
 * of content the reader cannot read every area of opens there as "Map of
 * content (the entries you can read)". Every string from the source is shown
 * as text. Reaching the end of the list reads the next page automatically at
 * most once per cursor, never after a failure or a cursor the list has already
 * read, never while a read is in flight, and at most BROWSE_AUTO_PAGE_CEILING
 * times per list; "More notes" reads on, one click per page.
 */
export function KnowledgeBrowse({ sources, initial, onFiltersChange, linkState, principalId, openedHandles, onOpenHandle }: KnowledgeBrowseProps) {
  // KV-8: a choice from the address is used only when this list offers it, so no read is made for anything else.
  const [sourceId, setSourceId] = useState(() => {
    const wanted = initial?.sourceId;
    return wanted && sources.some((entry) => entry.id === wanted) ? wanted : sources[0]?.id ?? '';
  });
  const [show, setShow] = useState<BrowseShow>(() => { const wanted = initial?.show; return isBrowseShow(wanted) ? wanted : 'moc'; });
  const [area, setArea] = useState(() => {
    const wanted = initial?.area;
    const start = sources.find((entry) => entry.id === initial?.sourceId) ?? sources[0];
    return wanted && browseAreas(start).includes(wanted) ? wanted : '';
  });
  const [order, setOrder] = useState<BrowseOrder>(() => { const wanted = initial?.order; return isBrowseOrder(wanted) ? wanted : 'title'; });
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<BrowseState>({ status: 'loading' });
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  const forceRefreshRef = useRef(false);
  const walkRef = useRef<BrowseWalk>(newWalk());
  const endRef = useRef<HTMLDivElement>(null);
  const source = sources.find((entry) => entry.id === sourceId) ?? sources[0];
  const activeId = source?.id ?? '';
  const areas = browseAreas(source);
  const browseParams = new URLSearchParams({ tab: 'notes' });
  if (activeId) browseParams.set('source', activeId);
  if (show !== 'moc') browseParams.set('show', show);
  if (area) browseParams.set('area', area);
  if (order !== 'title') browseParams.set('order', order);
  const browseCacheKey = `?${browseParams.toString()}`;

  useEffect(() => {
    if (!sources.some((entry) => entry.id === sourceId) && sources[0]) setSourceId(sources[0].id);
  }, [sources, sourceId]);
  useEffect(() => { if (area && !areas.includes(area)) setArea(''); }, [area, areas]);
  useEffect(() => { onFiltersChange?.({ sourceId: activeId, show, area, order }); }, [onFiltersChange, activeId, show, area, order]);

  const pendingScrollYRef = useRef<number | null>(null);

  // The first page of the list; a new list (source, show, area, order) starts a new walk.
  useEffect(() => {
    walkRef.current.inFlight?.abort();
    walkRef.current = newWalk();
    const walk = walkRef.current;
    if (!activeId) return undefined;
    if (!forceRefreshRef.current && isValidPrincipalId(principalId)) {
      const cached = readKnowledgeSessionCache(principalId, browseCacheKey);
      if (cached && cached.kind === 'browse') {
        walk.seen = new Set(cached.seenCursors);
        walk.autoReads = cached.autoReads;
        walk.blocked = cached.blocked;
        pendingScrollYRef.current = cached.scrollY;
        setRestoredAt(cached.savedAt);
        setState({ status: 'ready', page: cached.page, loadingMore: false, ...(cached.stalled ? { stalled: true } : {}) });
        return () => { walk.inFlight?.abort(); };
      }
    }
    forceRefreshRef.current = false;
    setRestoredAt(null);
    const controller = new AbortController();
    setState({ status: 'loading' });
    void loadNoteList({ sourceId: activeId, show, ...(area ? { area } : {}), order, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted || walkRef.current !== walk) return;
      if (result.ok && result.page.after) walk.seen.add(result.page.after);
      if (result.ok && isValidPrincipalId(principalId)) {
        writeKnowledgeSessionCache(principalId, browseCacheKey, {
          kind: 'browse',
          scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
          filters: { sourceId: activeId, show, area, order },
          page: result.page,
          seenCursors: [...walk.seen],
          autoReads: walk.autoReads,
          blocked: walk.blocked,
        });
      }
      // not_available_yet is the source's answer for every reader until its link index is present: the "link index
      // update" state, never an error and never an empty list that reads as "no notes".
      if (result.ok) setState({ status: 'ready', page: result.page, loadingMore: false });
      else setState(result.failure.text === LINK_INDEX_PENDING_TEXT ? { status: 'notYet' } : { status: 'failed', failure: result.failure });
    });
    return () => { controller.abort(); walk.inFlight?.abort(); };
  }, [activeId, show, area, order, attempt, principalId, browseCacheKey]);

  useEffect(() => {
    if (pendingScrollYRef.current === null || state.status !== 'ready' || restoredAt === null) return;
    const targetY = pendingScrollYRef.current;
    pendingScrollYRef.current = null;
    if (typeof window === 'undefined' || targetY <= 0 || typeof window.scrollTo !== 'function') return;
    window.scrollTo(0, targetY);
    if (typeof window.requestAnimationFrame === 'function') {
      const rafId = window.requestAnimationFrame(() => {
        if (Math.abs(window.scrollY - targetY) > 2) window.scrollTo(0, targetY);
      });
      return () => {
        if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
      };
    }
  }, [state, restoredAt]);

  // The next page. `auto` (the end of the list in view) reads each cursor at most once, never after a failure or a
  // loop, and at most BROWSE_AUTO_PAGE_CEILING times per list; a click ("More notes") always may.
  const more = useCallback((mode: 'auto' | 'click' = 'click') => {
    const walk = walkRef.current;
    if (state.status !== 'ready' || !state.page.truncated || !state.page.after || state.loadingMore || walk.inFlight) return;
    const cursor = state.page.after;
    if (mode === 'auto') {
      if (walk.blocked || walk.autoReads >= BROWSE_AUTO_PAGE_CEILING) return;
      walk.autoReads += 1;
    }
    const current = state;
    const controller = new AbortController();
    walk.inFlight = controller;
    setState({ ...current, loadingMore: true, moreFailed: false });
    void loadNoteList({ sourceId: activeId, show, ...(area ? { area } : {}), order, after: cursor, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted || walkRef.current !== walk) return;
      walk.inFlight = null;
      if (!result.ok) {
        walk.blocked = true;
        setState({ ...current, loadingMore: false, moreFailed: true });
        return;
      }
      const merged = appendBrowsePage(current.page, result.page);
      const next = result.page.truncated ? result.page.after : undefined;
      if (result.page.truncated && (!next || walk.seen.has(next))) {
        // The same cursor again, or one this list already read: stop, never loop.
        walk.blocked = true;
        const stalledPage = { ...merged, truncated: false, after: undefined };
        if (isValidPrincipalId(principalId)) {
          writeKnowledgeSessionCache(principalId, browseCacheKey, {
            kind: 'browse', scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
            filters: { sourceId: activeId, show, area, order }, page: stalledPage,
            seenCursors: [...walk.seen], autoReads: walk.autoReads, blocked: walk.blocked, stalled: true,
          });
        }
        setState({ status: 'ready', page: stalledPage, loadingMore: false, stalled: true });
        return;
      }
      if (next) walk.seen.add(next);
      if (isValidPrincipalId(principalId)) {
        writeKnowledgeSessionCache(principalId, browseCacheKey, {
          kind: 'browse', scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
          filters: { sourceId: activeId, show, area, order }, page: merged,
          seenCursors: [...walk.seen], autoReads: walk.autoReads, blocked: walk.blocked,
        });
      }
      setState({ status: 'ready', page: merged, loadingMore: false });
    });
  }, [state, activeId, show, area, order, principalId, browseCacheKey]);
  const clickMore = useCallback(() => more('click'), [more]);

  // Reaching the end of the list reads the next page, when there is one. The observer may be made again on every
  // state change and report the visible end at once: the walk's guards (once per cursor, never after a failure or a
  // loop, one in flight, the ceiling) are what keep that from becoming a loop.
  const canAuto = state.status === 'ready' && state.page.truncated && !state.loadingMore && !state.moreFailed;
  useEffect(() => {
    const end = endRef.current;
    if (!end || !canAuto || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) more('auto'); });
    observer.observe(end);
    return () => observer.disconnect();
  }, [canAuto, more]);

  const sourceName = source?.name ?? '';
  const canGraph = sourceDeclaresGraph(source);
  return (
    <section className="knowledge-browse" aria-labelledby="knowledge-browse-heading">
      <h2 id="knowledge-browse-heading">Browse</h2>
      <p className="knowledge-browse-intro">
        Notes and maps of content you can read, as the source lists them for you. A map of content opens in the
        reader; if you cannot read every area it covers, the reader shows the entries you can read.
      </p>
      <div className="knowledge-browse-controls" role="group" aria-label="Browse filters">
        {sources.length > 1 && (
          <div className="knowledge-browse-field">
            <label htmlFor="knowledge-browse-source">Source</label>
            <Select id="knowledge-browse-source" value={activeId} onChange={(e) => setSourceId(e.target.value)}>
              {sources.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </Select>
          </div>
        )}
        <div className="knowledge-browse-field">
          <label htmlFor="knowledge-browse-show">Show</label>
          <Select id="knowledge-browse-show" value={show} onChange={(e) => setShow(e.target.value as BrowseShow)}>
            {BROWSE_SHOW_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </div>
        <div className="knowledge-browse-field">
          <label htmlFor="knowledge-browse-area">Area</label>
          <Select id="knowledge-browse-area" value={area} onChange={(e) => setArea(e.target.value)}>
            <option value="">All areas</option>
            {areas.map((category) => <option key={category} value={category}>{category}</option>)}
          </Select>
        </div>
        <div className="knowledge-browse-field">
          <label htmlFor="knowledge-browse-order">Sort by</label>
          <Select id="knowledge-browse-order" value={order} onChange={(e) => setOrder(e.target.value as BrowseOrder)}>
            {BROWSE_ORDER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </div>
      </div>

      {state.status === 'loading' && <p className="knowledge-browse-state" role="status">Reading the notes you can read…</p>}
      {state.status === 'notYet' && <p className="knowledge-browse-state knowledge-browse-pending">{LINK_INDEX_PENDING_TEXT}</p>}
      {state.status === 'failed' && (
        <div className="knowledge-browse-error" role="alert">
          <p>{failureMessage(state.failure)}</p>
          {state.failure.retry && <Button variant="secondary" size="compact" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>}
        </div>
      )}
      {state.status === 'ready' && (
        <>
          {restoredAt !== null && (
            <div className="knowledge-restored-banner" role="status">
              <span>{`Restored from ${formatRestoredTime(restoredAt)} — Re-run search to refresh`}</span>
              <Button
                variant="secondary"
                size="compact"
                onClick={() => {
                  if (isValidPrincipalId(principalId)) clearKnowledgeSessionCacheEntry(principalId, browseCacheKey);
                  forceRefreshRef.current = true;
                  setRestoredAt(null);
                  setAttempt((n) => n + 1);
                }}
              >
                Refresh
              </Button>
            </div>
          )}
          {state.page.notes.length === 0 ? <p className="knowledge-browse-state">{BROWSE_EMPTY_TEXT[show]}</p> : (
            <ol className="knowledge-browse-list" aria-label={`Notes in ${sourceName}`}>
              {state.page.notes.map((note) => {
                const noteTitle = cleanKnowledgeTitle(note.title);
                const noteSnippet = note.snippet ? cleanKnowledgePreviewSnippet(note.snippet) : '';
                return (
                <li key={note.handle} className="knowledge-browse-item">
                  <div className="knowledge-browse-row-head">
                    <Link className="knowledge-browse-title" onClick={() => { if (isValidPrincipalId(principalId) && typeof window !== 'undefined') updateKnowledgeSessionScrollY(principalId, browseCacheKey, window.scrollY); onOpenHandle?.(note.handle); }} to={knowledgeReadPath(activeId, note.handle)} state={linkState}>{noteTitle}</Link>
                    {openedHandles?.has(note.handle) && <span className="knowledge-opened-badge">Opened</span>}
                    {canGraph && (
                      <OpenInGraphLink
                        sourceId={activeId}
                        handle={note.handle}
                        state={linkState}
                        className="knowledge-browse-graph-link"
                        ariaLabel={`Open in graph: ${noteTitle}`}
                        onClick={() => {
                          if (isValidPrincipalId(principalId) && typeof window !== 'undefined') {
                            updateKnowledgeSessionScrollY(principalId, browseCacheKey, window.scrollY);
                          }
                          onOpenHandle?.(note.handle);
                        }}
                      />
                    )}
                  </div>
                  <span className="knowledge-browse-meta">{note.category} · {compartmentLabel(note.compartment)}</span>
                  {noteSnippet && <p className="knowledge-browse-snippet">{noteSnippet}</p>}
                </li>
                );
              })}
            </ol>
          )}
          {state.page.partial && <p className="knowledge-browse-state">{BROWSE_PARTIAL_TEXT}</p>}
          {state.moreFailed && <p className="knowledge-browse-state" role="status">{BROWSE_MORE_FAILED_TEXT}</p>}
          {state.stalled && <p className="knowledge-browse-state" role="status">{BROWSE_STALLED_TEXT}</p>}
          <div ref={endRef} className="knowledge-browse-end" aria-hidden="true" />
          {state.page.truncated && state.page.after && (
            <Button variant="secondary" size="compact" disabled={state.loadingMore} onClick={clickMore}>{state.loadingMore ? 'Loading…' : 'More notes'}</Button>
          )}
        </>
      )}
    </section>
  );
}

export { BROWSE_AUTO_PAGE_CEILING };
