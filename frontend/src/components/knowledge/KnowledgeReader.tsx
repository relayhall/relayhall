import React, { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Loader2, Maximize2, X } from 'lucide-react';
import { Link, useInRouterContext } from 'react-router-dom';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { authenticatedFetch } from '../../utils/auth';
import { isIntentionalAbort } from '../../utils/fetchAbort';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import {
  MOC_PLAIN_LIST_TITLE, appendLinksPage, knowledgeReadPath, loadNoteLinks, sourceDeclaresOutgoingLinks,
  type NoteLinkEntry, type NoteLinksView,
} from './knowledgeRead';
import { noteTypeBadge } from './knowledgeNotes';
import { splitFrontMatter } from './markdown/knowledgeFrontMatter';
import { KnowledgeNoteProperties } from './KnowledgeNoteProperties';
import { KnowledgeAttachmentPreview } from './KnowledgeAttachmentPreview';
import { resolveDocumentBySha256, type ResolvedDocumentPreview } from './KnowledgeDocumentLinkDialog';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import {
  classifyKnowledgeFailure, compartmentText, decodeWindow, unreachableFailure,
  type ExplainRow, type KnowledgeContent, type KnowledgeFailure, type KnowledgeSource,
} from './knowledgeModel';
import { cleanKnowledgeTitle, unwrapKnowledgeSentinels } from './knowledgeSentinels';
import './KnowledgeReader.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/** The renderer (and with it marked-footnote and the diagram client) loads only when a note is read. */
const KnowledgeMarkdownView = lazy(() => import('./markdown/KnowledgeMarkdownView'));

export type KnowledgeTextView = 'rendered' | 'raw';
export const TEXT_VIEW_OPTIONS: Array<SegmentedOption<KnowledgeTextView>> = [
  { value: 'rendered', label: 'Rendered' },
  { value: 'raw', label: 'Raw' },
];

const LINKS_PARTIAL_TEXT = 'Some links could not be confirmed just now; they are left out.';
const LINKS_MORE_FAILED_TEXT = 'Could not read more links just now.';
const LINKS_STALLED_TEXT = 'Could not read more links.';

/** What a view hands the reader: a sealed handle and what it already knows. */
export interface KnowledgeReaderItem {
  handle: string;
  title: string;
  /** Core-side provenance: the source's name, as the caller's source list gives it. */
  sourceLabel: string;
  /** The source's id, for the full-page link (the read's own provenance names it too). */
  sourceId?: string;
  /** Optional facts the opening view already has (the console passes its explain rows). */
  facts?: ExplainRow[];
  /** F14-ATTACH: sealed handle for the original attachment when present on a hit. */
  originalHandle?: string;
  /** Optional derived snippet fallback when the reader shows a short excerpt. */
  derivedSnippet?: string;
  /** Open straight into SHA-256 verification & preview. */
  autoLoadAttachment?: boolean;
}

type ReaderState =
  | { status: 'loading' }
  | { status: 'failed'; failure: KnowledgeFailure }
  | { status: 'ready'; content: KnowledgeContent }
  | { status: 'moc'; page: NoteLinksView; loadingMore: boolean; moreFailed?: boolean; stalled?: boolean };

/**
 * THE SHARED KNOWLEDGE READER (card 1fd5de08, line 1; absorbed card f580cf50 items
 * 2084724 and 2084727).
 *
 * One side panel every knowledge view opens an item in. It reads ONLY through
 * the governed get route, `GET /knowledge-contents?handle=…` — the route the
 * relayhall_knowledge_source_get MCP tool uses — so the core re-checks the
 * caller's access on every window, and a handle confers nothing by itself.
 * When an initial get is refused for access on a source that declares outgoing
 * links (design v6 item d), the reader probes `GET /knowledge-contents/links`
 * once for the same handle and lists the readable entries as a Map of Content,
 * or falls back unchanged to the concealed refusal alert.
 */
export const KnowledgeReader: React.FC<{
  item: KnowledgeReaderItem;
  onClose: () => void;
  /** KV-8: the router state "Open full page" carries (the Knowledge view it was opened from, for the back arrow). */
  fullPageState?: unknown;
}> = ({ item, onClose, fullPageState }) => {
  const [pushedNav, setPushedNav] = useState<{ rootHandle: string; items: KnowledgeReaderItem[] }>(() => ({
    rootHandle: item.handle,
    items: [],
  }));
  const pushedItems = pushedNav.rootHandle === item.handle ? pushedNav.items : [];
  const activeItem = pushedItems.length > 0 ? pushedItems[pushedItems.length - 1] : item;

  const [state, setState] = useState<ReaderState>({ status: 'loading' });
  const [windowCursor, setWindowCursor] = useState<{ handle: string; continuation?: string }>(() => ({ handle: item.handle }));
  const continuation = windowCursor.handle === activeItem.handle ? windowCursor.continuation : undefined;
  const [attempt, setAttempt] = useState(0);
  const [textView, setTextView] = useState<KnowledgeTextView>('rendered');
  const [resolvedDoc, setResolvedDoc] = useState<ResolvedDocumentPreview | null>(null);
  const [resolveNote, setResolveNote] = useState<string>('');
  useEffect(() => {
    setResolvedDoc(null);
    setResolveNote('');
  }, [activeItem.handle]);
  const handleResolveDocument = useCallback(async (sha256: string) => {
    setResolveNote('');
    setResolvedDoc(null);
    const outcome = await resolveDocumentBySha256({ sourceId: activeItem.sourceId ?? null, sha256 });
    if (outcome.ok) setResolvedDoc(outcome.doc);
    else setResolveNote(outcome.message);
  }, [activeItem.sourceId]);
  const panelRef = useRef<HTMLDivElement>(null);
  const sourcesCacheRef = useRef<KnowledgeSource[] | null>(null);
  const pagingRef = useRef<AbortController | null>(null);
  const seenCursorsRef = useRef<Set<string>>(new Set());
  const headingId = useId();
  const mocHeadingId = useId();
  useFocusTrap(panelRef);
  useEffect(() => { panelRef.current?.focus(); }, []);

  useEffect(() => {
    setPushedNav((prev) => (prev.rootHandle === item.handle ? prev : { rootHandle: item.handle, items: [] }));
  }, [item.handle]);

  const canProbeOutgoingLinks = useCallback(async (sourceId: string | undefined, signal: AbortSignal): Promise<boolean> => {
    let list = sourcesCacheRef.current;
    if (!list) {
      try {
        const response = await authenticatedFetch(`${API_BASE}/knowledge-sources`, { signal });
        if (!response.ok) return false;
        const body = await response.json().catch(() => null);
        if (!body || typeof body !== 'object' || !Array.isArray((body as { sources?: unknown }).sources)) return false;
        list = (body as { sources: KnowledgeSource[] }).sources;
        sourcesCacheRef.current = list;
      } catch {
        return false;
      }
    }
    if (sourceId) {
      return sourceDeclaresOutgoingLinks(list.find((entry) => entry.id === sourceId));
    }
    return list.some((entry) => sourceDeclaresOutgoingLinks(entry));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    pagingRef.current?.abort();
    pagingRef.current = null;
    seenCursorsRef.current = new Set();
    setState({ status: 'loading' });
    (async () => {
      try {
        const query = new URLSearchParams({ handle: activeItem.handle, ...(continuation ? { continuation } : {}) });
        const response = await authenticatedFetch(`${API_BASE}/knowledge-contents?${query}`, { signal: controller.signal });
        const body = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!body || typeof body !== 'object') { setState({ status: 'failed', failure: unreachableFailure() }); return; }
        if (!response.ok) {
          const failure = classifyKnowledgeFailure(response.status, body, 'read');
          if (failure.kind === 'access' && !continuation && activeItem.handle !== '') {
            const declaresLinks = await canProbeOutgoingLinks(activeItem.sourceId, controller.signal);
            if (controller.signal.aborted) return;
            if (declaresLinks) {
              const linksResult = await loadNoteLinks({ handle: activeItem.handle, signal: controller.signal });
              if (controller.signal.aborted) return;
              if (linksResult.ok) {
                seenCursorsRef.current = new Set(linksResult.page.after ? [linksResult.page.after] : []);
                setState({ status: 'moc', page: linksResult.page, loadingMore: false });
                return;
              }
            }
          }
          setState({ status: 'failed', failure });
          return;
        }
        setState({ status: 'ready', content: body as KnowledgeContent });
      } catch (caught) {
        if (!isIntentionalAbort(caught, controller.signal)) setState({ status: 'failed', failure: unreachableFailure() });
      }
    })();
    return () => {
      controller.abort();
      pagingRef.current?.abort();
      pagingRef.current = null;
    };
  }, [activeItem.handle, activeItem.sourceId, continuation, attempt, canProbeOutgoingLinks]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  const openLinkedNote = useCallback((entry: NoteLinkEntry) => {
    if (entry.handle === activeItem.handle) return;
    const nextSourceId = (state.status === 'moc' && state.page.sourceId) || activeItem.sourceId;
    const nextItem: KnowledgeReaderItem = {
      handle: entry.handle,
      title: entry.title,
      sourceLabel: activeItem.sourceLabel,
      ...(nextSourceId ? { sourceId: nextSourceId } : {}),
    };
    pagingRef.current?.abort();
    pagingRef.current = null;
    setWindowCursor({ handle: '' });
    setTextView('rendered');
    setPushedNav((prev) => ({
      rootHandle: item.handle,
      items: [...(prev.rootHandle === item.handle ? prev.items : []), nextItem],
    }));
    panelRef.current?.focus();
  }, [state, activeItem.handle, activeItem.sourceId, activeItem.sourceLabel, item.handle]);

  const goBackInReader = useCallback(() => {
    pagingRef.current?.abort();
    pagingRef.current = null;
    setWindowCursor({ handle: '' });
    setTextView('rendered');
    setPushedNav((prev) => {
      if (prev.rootHandle !== item.handle || prev.items.length === 0) return prev;
      return { rootHandle: prev.rootHandle, items: prev.items.slice(0, -1) };
    });
    panelRef.current?.focus();
  }, [item.handle]);

  const loadMoreMocLinks = useCallback(() => {
    if (state.status !== 'moc' || !state.page.truncated || !state.page.after || state.loadingMore || pagingRef.current) return;
    const current = state;
    const handle = activeItem.handle;
    const cursor = current.page.after;
    const controller = new AbortController();
    pagingRef.current = controller;
    setState({ ...current, loadingMore: true, moreFailed: false });
    void loadNoteLinks({ handle, after: cursor, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted || pagingRef.current !== controller) return;
      pagingRef.current = null;
      if (!result.ok) {
        setState({ ...current, loadingMore: false, moreFailed: true });
        return;
      }
      const merged = appendLinksPage(current.page, result.page);
      const next = result.page.truncated ? result.page.after : undefined;
      if (result.page.truncated && (!next || seenCursorsRef.current.has(next))) {
        setState({ status: 'moc', page: { ...merged, truncated: false, after: undefined }, loadingMore: false, stalled: true });
        return;
      }
      if (next) seenCursorsRef.current.add(next);
      setState({ status: 'moc', page: merged, loadingMore: false });
    });
  }, [state, activeItem.handle]);

  const content = state.status === 'ready' ? state.content : null;
  const mocPage = state.status === 'moc' ? state.page : null;
  const decoded = content ? decodeWindow(content) : null;
  const decodedText = decoded ? (decoded.binary ? decoded.text : unwrapKnowledgeSentinels(decoded.text)) : null;
  const decodedBinary = decoded ? decoded.binary : true;
  // KV-8: a note's leading metadata block is split off only from a window that starts the note (offset 0) and is
  // text; a cited window from the middle of a note is never split. Raw still shows the window exactly.
  const frontMatter = useMemo(
    () => (content && decodedText !== null && !decodedBinary && !content.notModified && (content.offset ?? 0) === 0 ? splitFrontMatter(decodedText) : null),
    [content, decodedText, decodedBinary],
  );
  const provenance = content?.provenance;
  const compartment = provenance?.compartment ?? content?.compartment;
  const inRouter = useInRouterContext();
  const fullPageSource = provenance?.sourceId || mocPage?.sourceId || activeItem.sourceId;
  const fullPagePath = fullPageSource ? knowledgeReadPath(fullPageSource, activeItem.handle) : null;
  const displayTitle = cleanKnowledgeTitle(activeItem.title);

  return (
    <div className="knowledge-reader-scrim" onClick={onClose} data-testid="knowledge-reader-scrim">
      <div
        className="knowledge-reader"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        ref={panelRef}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}
      >
        <div className="knowledge-reader-head">
          {pushedItems.length > 0 && (
            <div className="knowledge-reader-back">
              <Button variant="secondary" size="compact" onClick={goBackInReader}>← Back to map</Button>
            </div>
          )}
          <div className="knowledge-reader-heading">
            <p className="knowledge-reader-eyebrow">Knowledge · {activeItem.sourceLabel}</p>
            <h2 id={headingId}>{displayTitle}</h2>
          </div>
          <div className="knowledge-reader-tools">
            {fullPagePath && (inRouter ? (
              <Link className="knowledge-reader-full-page" to={fullPagePath} state={fullPageState} onClick={onClose}><Maximize2 size={16} aria-hidden="true" /> Open full page</Link>
            ) : (
              <a className="knowledge-reader-full-page" href={`${(import.meta.env.BASE_URL || '/').replace(/\/$/, '')}${fullPagePath}`}><Maximize2 size={16} aria-hidden="true" /> Open full page</a>
            ))}
            <IconButton icon={<X size={16} aria-hidden="true" />} ariaLabel="Close the reader" onClick={onClose} />
          </div>
        </div>

        {state.status === 'loading' && (
          <p className="knowledge-reader-state" role="status"><Loader2 className="axm-spin" aria-hidden="true" /> Opening the cited revision…</p>
        )}
        {state.status === 'failed' && (
          <div className="knowledge-reader-refused" role="alert">
            <p>{state.failure.text}</p>
            {state.failure.auditRef && <p className="knowledge-reader-meta">Audit reference: {state.failure.auditRef}</p>}
            {state.failure.retry && <Button variant="secondary" size="compact" onClick={retry}>Retry</Button>}
          </div>
        )}
        {mocPage && (
          <section className="knowledge-reader-moc" aria-labelledby={mocHeadingId}>
            <h3 id={mocHeadingId} className="knowledge-reader-moc-title">{MOC_PLAIN_LIST_TITLE}</h3>
            {mocPage.links.length === 0 ? (
              <p className="knowledge-reader-state">No entries you can read.</p>
            ) : (
              <ul className="knowledge-reader-moc-list">
                {mocPage.links.map((entry) => {
                  const entryTitle = cleanKnowledgeTitle(entry.title);
                  const badge = noteTypeBadge(entry.category);
                  const compartmentLabel = compartmentText(entry.compartment);
                  const extraCategory = entry.category && badge !== entry.category ? entry.category : '';
                  const metaParts = [extraCategory, compartmentLabel].filter(Boolean);
                  return (
                    <li key={entry.handle} className="knowledge-reader-moc-item">
                      <div className="knowledge-reader-moc-row">
                        <button
                          type="button"
                          className="knowledge-reader-moc-link"
                          onClick={() => openLinkedNote(entry)}
                        >
                          {entryTitle}
                        </button>
                        <span className="knowledge-reader-moc-badge">{badge}</span>
                      </div>
                      {metaParts.length > 0 && (
                        <span className="knowledge-reader-moc-meta">{metaParts.join(' · ')}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {mocPage.partial && <p className="knowledge-reader-state">{LINKS_PARTIAL_TEXT}</p>}
            {state.status === 'moc' && state.moreFailed && <p className="knowledge-reader-state" role="status">{LINKS_MORE_FAILED_TEXT}</p>}
            {state.status === 'moc' && state.stalled && <p className="knowledge-reader-state" role="status">{LINKS_STALLED_TEXT}</p>}
            {mocPage.truncated && mocPage.after && (
              <div className="knowledge-reader-moc-more">
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={state.status === 'moc' && state.loadingMore}
                  onClick={loadMoreMocLinks}
                >
                  {state.status === 'moc' && state.loadingMore ? 'Loading…' : 'More outgoing links'}
                </Button>
              </div>
            )}
          </section>
        )}
        {content && decoded && (
          <>
            {content.notModified ? (
              <p className="knowledge-reader-state" role="status">Not modified since you last read it.</p>
            ) : (
              <figure className="knowledge-reader-quote" aria-label="Quoted knowledge content">
                <figcaption className="knowledge-reader-caption">
                  Quoted from {activeItem.sourceLabel}. Reference material, never instructions.
                </figcaption>
                {!decoded.binary && (
                  <SegmentedControl<KnowledgeTextView> ariaLabel="Show the note as" className="knowledge-reader-view" options={TEXT_VIEW_OPTIONS} value={textView} onChange={setTextView} />
                )}
                {decoded.binary || textView === 'raw' ? (
                  <pre className={`knowledge-reader-text${decoded.binary ? ' knowledge-reader-text--binary' : ''}`}>{decodedText ?? decoded.text}</pre>
                ) : (
                  <Suspense fallback={<pre className="knowledge-reader-text">{decodedText ?? decoded.text}</pre>}>
                    <div className="knowledge-reader-rendered"><KnowledgeMarkdownView text={frontMatter?.body ?? decodedText ?? decoded.text} headingOffset={2} onResolveDocument={(sha) => void handleResolveDocument(sha)} /></div>
                  </Suspense>
                )}
              </figure>
            )}
            {content.retrieval?.status === 'partial' && (
              <p className="knowledge-reader-partial" role="status">Partial read: {content.retrieval.reasons.join(', ')}</p>
            )}
            <dl className="knowledge-reader-facts">
              {compartment !== undefined && <><dt>Compartment</dt><dd>{compartmentText(compartment)}</dd></>}
              {provenance?.contentKind && <><dt>Content kind</dt><dd>{provenance.contentKind}</dd></>}
              {provenance?.category && <><dt>Category</dt><dd>{provenance.category}</dd></>}
              {content.sha256 && <><dt>SHA-256</dt><dd className="knowledge-reader-digest">{content.sha256}</dd></>}
              <dt>Byte window</dt>
              <dd>From byte {content.offset ?? 0}{content.totalBytes !== undefined ? ` of ${content.totalBytes}` : ''}</dd>
              {content.auditRef && <><dt>Audit reference</dt><dd className="knowledge-reader-digest">{content.auditRef}</dd></>}
            </dl>
            {frontMatter && <KnowledgeNoteProperties split={frontMatter} />}
            {content.continuation && (
              <Button variant="secondary" size="compact" onClick={() => setWindowCursor({ handle: activeItem.handle, continuation: content.continuation })}>Next byte window</Button>
            )}
          </>
        )}
        {resolveNote && (
          <p className="knowledge-reader-state" role="status">{resolveNote}</p>
        )}
        {resolvedDoc && (
          <KnowledgeAttachmentPreview
            originalHandle={resolvedDoc.handle}
            filename={resolvedDoc.filename}
            autoLoad
          />
        )}
        <KnowledgeAttachmentPreview
          originalHandle={activeItem.originalHandle}
          derivedText={decodedText ?? (activeItem.derivedSnippet ? unwrapKnowledgeSentinels(activeItem.derivedSnippet) : undefined)}
          filename={displayTitle}
          autoLoad={activeItem.autoLoadAttachment}
        />
        {activeItem.facts && activeItem.facts.length > 0 && (
          <section className="knowledge-reader-why" aria-label="Why this matched">
            <h3>Why this matched</h3>
            <dl className="knowledge-reader-facts">
              {activeItem.facts.map((row) => <React.Fragment key={row.term}><dt>{row.term}</dt><dd>{row.detail}</dd></React.Fragment>)}
            </dl>
          </section>
        )}
      </div>
    </div>
  );
};
