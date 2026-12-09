import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink, Eye } from 'lucide-react';
import { Button } from '../Button';
import {
  GRAPH_NOT_AVAILABLE_YET_TEXT,
  formatGraphReferenceSummary,
  loadNoteLinks,
  type GraphNoteLinkEntry,
  type GraphReference,
} from './knowledgeGraph';
import {
  compartmentText,
  failureMessage,
  type KnowledgeFailure,
} from './knowledgeModel';
import { referencePath, referenceProvenanceText } from './knowledgeNotes';
import {
  appendBacklinksPage,
  knowledgeReadPath,
  loadNoteBacklinks,
  type NoteBacklinkEntry,
  type NoteBacklinksView,
} from './knowledgeRead';
import { cleanKnowledgeTitle } from './knowledgeSentinels';
import './KnowledgeNodeViewer.css';

export type NodeViewerRelationTab = 'shown' | 'outgoing' | 'backlinks';

export interface ShownNodeConnectionItem {
  id: string;
  handle: string;
  title: string;
  direction: string;
}

export interface KnowledgeNodeViewerRelationsProps {
  sourceId: string;
  nodeHandle: string;
  supportsLinks: boolean;
  supportsBacklinks: boolean;
  references: readonly GraphReference[];
  shownConnections: readonly ShownNodeConnectionItem[];
  shownConnectionsTitle: string;
  linkState?: unknown;
  onSelectShownNode: (item: ShownNodeConnectionItem) => void;
  onQuickPeekPeer: (peer: { handle: string; title: string }) => void;
}

type AsyncLinksState =
  | { status: 'idle' }
  | { status: 'loading'; items: GraphNoteLinkEntry[]; truncated: boolean; after?: string }
  | { status: 'notYet' }
  | { status: 'failed'; failure: KnowledgeFailure; items: GraphNoteLinkEntry[]; truncated: boolean; after?: string }
  | { status: 'ready'; items: GraphNoteLinkEntry[]; truncated: boolean; after?: string; partial: boolean };

type AsyncBacklinksState =
  | { status: 'idle' }
  | { status: 'loading'; view: NoteBacklinksView | null }
  | { status: 'notYet' }
  | { status: 'failed'; failure: KnowledgeFailure; view: NoteBacklinksView | null }
  | { status: 'ready'; view: NoteBacklinksView };

/**
 * Shared Node Viewer relationship panel (`F14` Line 6, `1fd5de08` / `2085210`).
 *
 * Renders the immediate shown connections + Task/Report provenance chips on the
 * default `Shown` tab (zero extra network requests until requested) and lazily
 * hydrates paginated `Outgoing` (`/knowledge-contents/links`) and `Backlinks`
 * (`/knowledge-contents/backlinks`) backed by RelayBrain Native PG protocol-2.
 */
export function KnowledgeNodeViewerRelations({
  sourceId,
  nodeHandle,
  supportsLinks,
  supportsBacklinks,
  references,
  shownConnections,
  shownConnectionsTitle,
  linkState,
  onSelectShownNode,
  onQuickPeekPeer,
}: KnowledgeNodeViewerRelationsProps) {
  const [activeTab, setActiveTab] = useState<NodeViewerRelationTab>('shown');
  const [linksState, setLinksState] = useState<AsyncLinksState>({ status: 'idle' });
  const [backlinksState, setBacklinksState] = useState<AsyncBacklinksState>({ status: 'idle' });

  const linksCacheRef = useRef<Map<string, AsyncLinksState>>(new Map());
  const backlinksCacheRef = useRef<Map<string, AsyncBacklinksState>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const cacheKey = `${sourceId}:${nodeHandle}`;

  useEffect(() => {
    abortRef.current?.abort();
    setActiveTab('shown');
    setLinksState(linksCacheRef.current.get(cacheKey) ?? { status: 'idle' });
    setBacklinksState(backlinksCacheRef.current.get(cacheKey) ?? { status: 'idle' });
    return () => {
      abortRef.current?.abort();
    };
  }, [cacheKey]);

  const fetchOutgoing = useCallback(
    async (after?: string) => {
      if (!supportsLinks) return;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const existing =
        linksState.status === 'ready' || linksState.status === 'failed'
          ? { items: linksState.items, truncated: linksState.truncated, after: linksState.after }
          : { items: [], truncated: false };
      setLinksState({ status: 'loading', ...existing });
      try {
        const res = await loadNoteLinks({ handle: nodeHandle, after, signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        if (!res.ok) {
          if (res.code === 'not_available_yet') {
            const next: AsyncLinksState = { status: 'notYet' };
            linksCacheRef.current.set(cacheKey, next);
            setLinksState(next);
            return;
          }
          setLinksState({ status: 'failed', failure: res.failure, ...existing });
          return;
        }
        const held = new Set(existing.items.map((item) => item.noteId ?? item.handle));
        const merged = [
          ...existing.items,
          ...res.data.links.filter((item) => !held.has(item.noteId ?? item.handle)),
        ];
        const next: AsyncLinksState = {
          status: 'ready',
          items: merged,
          truncated: res.data.truncated,
          after: res.data.after,
          partial: res.data.partial,
        };
        linksCacheRef.current.set(cacheKey, next);
        setLinksState(next);
      } catch {
        // Aborted reads leave state unchanged.
      }
    },
    [cacheKey, linksState, nodeHandle, supportsLinks],
  );

  const fetchBacklinks = useCallback(
    async (after?: string) => {
      if (!supportsBacklinks) return;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const existingView =
        backlinksState.status === 'ready' || backlinksState.status === 'failed'
          ? backlinksState.view
          : null;
      setBacklinksState({ status: 'loading', view: existingView });
      try {
        const res = await loadNoteBacklinks({ handle: nodeHandle, after, signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        if (!res.ok) {
          if (res.code === 'not_available_yet') {
            const next: AsyncBacklinksState = { status: 'notYet' };
            backlinksCacheRef.current.set(cacheKey, next);
            setBacklinksState(next);
            return;
          }
          setBacklinksState({ status: 'failed', failure: res.failure, view: existingView });
          return;
        }
        const mergedView = existingView ? appendBacklinksPage(existingView, res.page) : res.page;
        const next: AsyncBacklinksState = { status: 'ready', view: mergedView };
        backlinksCacheRef.current.set(cacheKey, next);
        setBacklinksState(next);
      } catch {
        // Aborted reads leave state unchanged.
      }
    },
    [backlinksState, cacheKey, nodeHandle, supportsBacklinks],
  );

  const chooseTab = (tab: NodeViewerRelationTab) => {
    setActiveTab(tab);
    if (tab === 'outgoing' && supportsLinks && linksState.status === 'idle') {
      void fetchOutgoing();
    } else if (tab === 'backlinks' && supportsBacklinks && backlinksState.status === 'idle') {
      void fetchBacklinks();
    }
  };

  const renderRemoteEntry = (
    entry: GraphNoteLinkEntry | NoteBacklinkEntry,
    rawAnchor?: string,
  ) => {
    const cleanTitle = cleanKnowledgeTitle(entry.title);
    const matchingShown = shownConnections.find((item) => item.handle === entry.handle);
    return (
      <li key={`${entry.noteId ?? entry.handle}`} className="kv-node-viewer-item">
        <div className="kv-node-viewer-item-row">
          <span className="kv-node-viewer-item-title">{cleanTitle}</span>
          <span className="kv-node-viewer-meta">{entry.category}</span>
        </div>
        <span className="kv-node-viewer-meta">
          {entry.contentKind} · {compartmentText(entry.compartment)}
        </span>
        {rawAnchor && <span className="kv-node-viewer-raw">{`via [[${rawAnchor}]]`}</span>}
        <div className="kv-node-viewer-item-actions">
          {matchingShown && (
            <button
              type="button"
              className="kv-node-viewer-link-btn"
              onClick={() => onSelectShownNode(matchingShown)}
            >
              Locate on map
            </button>
          )}
          <button
            type="button"
            className="kv-node-viewer-link-btn"
            aria-label={`Quick peek: ${cleanTitle}`}
            onClick={() => onQuickPeekPeer({ handle: entry.handle, title: cleanTitle })}
          >
            <Eye size={16} aria-hidden="true" />
            <span>Quick peek</span>
          </button>
          <Link
            className="kv-node-viewer-link-anchor"
            to={knowledgeReadPath(sourceId, entry.handle)}
            state={linkState}
          >
            <ExternalLink size={16} aria-hidden="true" />
            <span>Open</span>
          </Link>
        </div>
      </li>
    );
  };

  return (
    <div className="kv-node-viewer-relations">
      {(supportsLinks || supportsBacklinks) && (
        <div className="kv-node-viewer-tabs" role="tablist" aria-label="Node relationship views">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'shown'}
            className={
              activeTab === 'shown'
                ? 'kv-node-viewer-tab kv-node-viewer-tab--active'
                : 'kv-node-viewer-tab'
            }
            onClick={() => chooseTab('shown')}
          >
            Shown ({shownConnections.length + references.length})
          </button>
          {supportsLinks && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'outgoing'}
              className={
                activeTab === 'outgoing'
                  ? 'kv-node-viewer-tab kv-node-viewer-tab--active'
                  : 'kv-node-viewer-tab'
              }
              onClick={() => chooseTab('outgoing')}
            >
              Outgoing{linksState.status === 'ready' ? ` (${linksState.items.length})` : ''}
            </button>
          )}
          {supportsBacklinks && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'backlinks'}
              className={
                activeTab === 'backlinks'
                  ? 'kv-node-viewer-tab kv-node-viewer-tab--active'
                  : 'kv-node-viewer-tab'
              }
              onClick={() => chooseTab('backlinks')}
            >
              Backlinks
              {backlinksState.status === 'ready' ? ` (${backlinksState.view.backlinks.length})` : ''}
            </button>
          )}
        </div>
      )}

      {activeTab === 'shown' && (
        <>
          {references.length > 0 && (
            <div className="kv-node-viewer-section">
              <h3 className="kv-node-viewer-heading">Tasks and reports</h3>
              <ul className="kv-node-viewer-list">
                {references.map((ref) => {
                  const path = referencePath(ref);
                  const summary = formatGraphReferenceSummary(ref);
                  const provenance = referenceProvenanceText(ref);
                  return (
                    <li key={`${ref.kind}:${ref.id}:${ref.revision}`} className="kv-node-viewer-item">
                      {path ? (
                        <Link className="kv-node-viewer-ref-link" to={path}>
                          <span className="kv-node-viewer-item-title">{summary}</span>
                          <span className="kv-node-viewer-meta">{provenance}</span>
                        </Link>
                      ) : (
                        <>
                          <span className="kv-node-viewer-item-title">{summary}</span>
                          <span className="kv-node-viewer-meta">{provenance}</span>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {shownConnections.length > 0 && (
            <div className="kv-node-viewer-section">
              <h3 className="kv-node-viewer-heading">{shownConnectionsTitle}</h3>
              <ul className="kv-node-viewer-list">
                {shownConnections.map((rel) => (
                  <li key={rel.id} className="kv-node-viewer-item">
                    <span className="kv-node-viewer-meta">{rel.direction}</span>
                    <div className="kv-node-viewer-item-actions">
                      <button
                        type="button"
                        className="kv-node-viewer-link-btn"
                        onClick={() => onSelectShownNode(rel)}
                      >
                        {cleanKnowledgeTitle(rel.title)}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      {activeTab === 'outgoing' && (
        <div className="kv-node-viewer-section" aria-label="Outgoing links">
          {linksState.status === 'loading' && linksState.items.length === 0 && (
            <p className="kv-node-viewer-status" role="status">
              Loading outgoing links…
            </p>
          )}
          {linksState.status === 'notYet' && (
            <p className="kv-node-viewer-status" role="status">
              {GRAPH_NOT_AVAILABLE_YET_TEXT}
            </p>
          )}
          {linksState.status === 'failed' && (
            <div className="kv-node-viewer-retry" role="alert">
              <span>{failureMessage(linksState.failure)}</span>
              {linksState.failure.retry && (
                <Button variant="secondary" size="compact" onClick={() => void fetchOutgoing(linksState.after)}>
                  Retry
                </Button>
              )}
            </div>
          )}
          {(linksState.status === 'ready' ||
            (linksState.status === 'loading' && linksState.items.length > 0) ||
            (linksState.status === 'failed' && linksState.items.length > 0)) && (
            <>
              {linksState.items.length === 0 ? (
                <p className="kv-node-viewer-status">No readable outgoing links.</p>
              ) : (
                <ul className="kv-node-viewer-list">
                  {linksState.items.map((item) => renderRemoteEntry(item, item.raw))}
                </ul>
              )}
              {linksState.truncated && linksState.after && (
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={linksState.status === 'loading'}
                  onClick={() => void fetchOutgoing(linksState.after)}
                >
                  {linksState.status === 'loading' ? 'Loading…' : 'Show more outgoing'}
                </Button>
              )}
            </>
          )}
        </div>
      )}

      {activeTab === 'backlinks' && (
        <div className="kv-node-viewer-section" aria-label="Incoming backlinks">
          {backlinksState.status === 'loading' && !backlinksState.view && (
            <p className="kv-node-viewer-status" role="status">
              Loading backlinks…
            </p>
          )}
          {backlinksState.status === 'notYet' && (
            <p className="kv-node-viewer-status" role="status">
              {GRAPH_NOT_AVAILABLE_YET_TEXT}
            </p>
          )}
          {backlinksState.status === 'failed' && (
            <div className="kv-node-viewer-retry" role="alert">
              <span>{failureMessage(backlinksState.failure)}</span>
              {backlinksState.failure.retry && (
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => void fetchBacklinks(backlinksState.view?.after)}
                >
                  Retry
                </Button>
              )}
            </div>
          )}
          {((backlinksState.status === 'ready' && backlinksState.view) ||
            (backlinksState.status === 'loading' && backlinksState.view) ||
            (backlinksState.status === 'failed' && backlinksState.view)) &&
            backlinksState.view && (
              <>
                {backlinksState.view.backlinks.length === 0 ? (
                  <p className="kv-node-viewer-status">No readable backlinks.</p>
                ) : (
                  <ul className="kv-node-viewer-list">
                    {backlinksState.view.backlinks.map((item) => renderRemoteEntry(item))}
                  </ul>
                )}
                {backlinksState.view.truncated && backlinksState.view.after && (
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={backlinksState.status === 'loading'}
                    onClick={() => void fetchBacklinks(backlinksState.view?.after)}
                  >
                    {backlinksState.status === 'loading' ? 'Loading…' : 'Show more backlinks'}
                  </Button>
                )}
              </>
            )}
        </div>
      )}
    </div>
  );
}
