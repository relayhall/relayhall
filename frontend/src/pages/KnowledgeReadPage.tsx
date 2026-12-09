import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Link2, Loader2 } from 'lucide-react';
import { Button } from '../components/Button';
import { SegmentedControl } from '../components/ui/SegmentedControl';
import { TEXT_VIEW_OPTIONS, type KnowledgeTextView } from '../components/knowledge/KnowledgeReader';
import { authenticatedFetch } from '../utils/auth';
import { LINK_INDEX_PENDING_TEXT, compartmentText, type KnowledgeContent, type KnowledgeSource } from '../components/knowledge/knowledgeModel';
import { cleanKnowledgeTitle, unwrapKnowledgeSentinels } from '../components/knowledge/knowledgeSentinels';
import {
  MOC_PLAIN_LIST_TITLE, PAGE_REFUSED_TEXT, appendLinksPage, decodeJoined, knowledgeReadPath, loadNoteLinks, nextTrail,
  readKnowledgeWindows, sourceDeclaresLinks, sourceDeclaresNeighbourhood, sourceDeclaresOutgoingLinks, trailFromState,
  wikilinkTargets, type NoteLinksView, type ReadPageFailure, type ReadTrailStep,
  appendBacklinksPage, loadNoteBacklinks, sourceDeclaresBacklinks, type NoteBacklinksView,
  originFromState, originState,
} from '../components/knowledge/knowledgeRead';
import { frontMatterTitle, splitFrontMatter, type FrontMatterSplit } from '../components/knowledge/markdown/knowledgeFrontMatter';
import { KnowledgeNoteProperties, PROPERTIES_UNREAD } from '../components/knowledge/KnowledgeNoteProperties';
import { KnowledgeAttachmentPreview } from '../components/knowledge/KnowledgeAttachmentPreview';
import { resolveDocumentBySha256, type ResolvedDocumentPreview } from '../components/knowledge/KnowledgeDocumentLinkDialog';
import { OpenInGraphLink } from '../components/knowledge/OpenInGraphLink';
import { sourceDeclaresGraph } from '../components/knowledge/knowledgeGraph';
import {
  appendNeighbourhoodPage, directionLabel, loadNoteNeighbourhood, referencePath, referenceProvenanceText,
  type NoteNeighbourhoodView,
} from '../components/knowledge/knowledgeNotes';
import type { KnowledgeHeading, KnowledgeWikilinks } from '../components/knowledge/markdown/knowledgeMarkdown';
import { findAnchorTarget } from '../components/knowledge/markdown/knowledgeAnchors';
import './KnowledgeReadPage.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';
const KnowledgeMarkdownView = lazy(() => import('../components/knowledge/markdown/KnowledgeMarkdownView'));

type DocState =
  | { status: 'loading' }
  | { status: 'failed'; failure: ReadPageFailure }
  | { status: 'ready'; first: KnowledgeContent; bytes: Uint8Array; continuation?: string; partial: boolean; loadingMore: boolean; moreFailure?: ReadPageFailure };

type LinksState =
  | { status: 'hidden' }
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'notYet' }
  | { status: 'ready'; page: NoteNeighbourhoodView; loadingMore: boolean; moreFailed?: boolean };

/**
 * The note's outgoing links (S2), read through GET /knowledge-contents/links. `moreFailed`: the last next-page
 * read failed (the pages already read stay; only a click retries). `stalled`: the source answered a cursor this
 * walk had already seen, so the walk stopped rather than loop.
 */
type OutgoingState =
  | { status: 'hidden' }
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'notYet' }
  | { status: 'ready'; page: NoteLinksView; loadingMore: boolean; moreFailed?: boolean; stalled?: boolean };

/**
 * The automatic next-page reads one note view may make (review round 1, B1): at most once per cursor, never after a
 * failure or a looping cursor, and never more than this many. Eight pages are 192 links, the whole of nearly any
 * note (a native note version holds at most 200 links), and bound one view to about 200 source-side note reads
 * (each answer may confirm up to 25 notes). Past it, "More outgoing links" reads on, one click per page.
 */
export const AUTO_PAGE_READ_CEILING = 8;

/** One note view's walk through its outgoing links pages. */
interface LinkWalk {
  /** Every cursor the source has given this walk: one given again is a loop, so no cursor is read twice. */
  seen: Set<string>;
  autoReads: number;
  /** A failure or a loop: from here only a click reads. */
  blocked: boolean;
  inFlight: AbortController | null;
}
const newWalk = (): LinkWalk => ({ seen: new Set(), autoReads: 0, blocked: false, inFlight: null });

/**
 * G4: the backlinks walk, on the outgoing links' rule (KV-9, owner answer E907 "Add auto-loading"): the end of the
 * backlinks list in view reads the next page by itself, at most once per cursor, never after a failure or a looping
 * cursor, and at most AUTO_PAGE_READ_CEILING times per opened note; past it "More backlinks" reads on, one click a page.
 */
type BacklinksWalk = LinkWalk;
const newBacklinksWalk = (): BacklinksWalk => newWalk();

/** A refused get of a map of content (v6 item d): the one links read the page then makes for the same handle. */
type MapState =
  | { status: 'none' }
  | { status: 'probing' }
  | { status: 'refused' }
  | { status: 'ready'; page: NoteLinksView; loadingMore: boolean; moreFailed?: boolean };

/**
 * The backlinks panel (backlinks and graph design v1 §3.6, slice G4), shown only for a source that declares the
 * backlinks read. `unavailable` carries whether asking again can help: a source outage or an answer the core could
 * not read can (Retry); a refusal, or a read the source does not support, cannot. Paging (KV-9, E907): the end of
 * the list in view reads the next page by itself, up to the automatic page ceiling; "More backlinks" stays shown
 * throughout and reads on past it. `moreFailed`: the last next page failed (the pages shown stay; automatic reads
 * stop; the button tries again). `stalled`: the source answered a cursor this walk had already read, so the walk
 * stopped rather than loop.
 */
type BacklinksState =
  | { status: 'hidden' }
  | { status: 'loading' }
  | { status: 'notYet' }
  | { status: 'unavailable'; retry: boolean }
  | { status: 'ready'; page: NoteBacklinksView; loadingMore: boolean; moreFailed?: boolean; stalled?: boolean };

/** G4 states, in the design's words (§3.6). No count of backlinks anywhere (owner answer Q4 A). */
const BACKLINKS_LOADING = "Reading the note's backlinks…";
/** The same words whether nothing links here or only notes this reader cannot read do. */
const BACKLINKS_EMPTY = 'No notes you can read link here.';
const BACKLINKS_PARTIAL = 'Some notes could not be confirmed just now.';
const BACKLINKS_UNAVAILABLE = 'Backlinks are not available right now.';
/** A next page that failed: the pages already shown stay; the button tries again. */
const BACKLINKS_MORE_FAILED = 'Could not load more; try again.';
/** The source gave a cursor this walk had already read: the walk stops instead of looping. */
const BACKLINKS_STALLED = 'Could not read more backlinks.';
const BACKLINKS_MORE = 'More backlinks';

const LINKS_UNAVAILABLE = 'Links are not available for this source right now.';
const LINKS_PARTIAL = 'Some links could not be confirmed just now; they are left out.';
/** A next page that failed: the pages already read stay; the button tries again. */
const LINKS_MORE_FAILED = 'Could not read more links just now.';
/** The source gave a cursor this walk had already read: the walk stops instead of looping. */
const LINKS_STALLED = 'Could not read more links.';
/** A grey link while more pages remain: said plainly, nothing is read for it. */
const LINK_NOT_LOADED = 'That link is not loaded yet: it may be on a later page of links, or it is not available to you. Use More outgoing links to read the next page.';

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

/** A reader href the link rewrite made (`<base>knowledge/read?…`), as the router path it opens. */
function routerPathOf(href: string): string | null {
  const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
  if (!href.startsWith(`${base}knowledge/read?`)) return null;
  return `/${href.slice(base.length)}`;
}

/**
 * THE FULL-PAGE KNOWLEDGE READER (card d1063d31, knowledge views design v5 §4, slice S1;
 * link browsing, card dc72ced5, §5 slice S2 as amended by v6).
 *
 * A note at its own link, `/knowledge/read?s=<source>&h=<sealed handle>`:
 * a readable column, a table of contents (h1-h3), what the core says about the
 * note, and its links. Read-only (owner answer Q12 A).
 *
 *  - The note is read ONLY through `GET /knowledge-contents`, joined up to
 *    2 MiB, then "Load the rest". The page-level refusal comes only from that
 *    read: every access refusal is ONE sentence with no cause and no code; a
 *    retired handle key says to search again (Q11 A); anything else is shown
 *    as the shared failure map words it. One exception (v6 item d): when the
 *    get refuses for access and the source declares the outgoing links read,
 *    the page asks that read ONCE for the same handle; if it answers, the page
 *    is "Map of content (the entries you can read)", the titles it released
 *    and nothing else of the note; otherwise the refusal.
 *  - The links panel is CAPABILITY-AWARE (design B6): a links read is made only
 *    for a source that declares it. A source without any gets no links request
 *    and no panel. If a links read fails for any reason the panel says links
 *    are not available and the page still renders.
 *  - Link browsing (S2): with the outgoing links read, "Outgoing links" lists
 *    what the source released, and every wikilink in the body whose exact text
 *    a page released becomes a link to that note's own page; the rest is grey
 *    text. The page never resolves a link name itself. More pages are read at
 *    the end of the note or on a grey link. Backlinks come from the
 *    neighbourhood read; a source whose link index is not updated yet says so.
 *    Each hop is a history entry, and the last ten hops are shown as a trail.
 *  - Backlinks panel (backlinks and graph design v1 §3.6, slice G4): for a
 *    source that declares the backlinks read, "Backlinks" lists the notes that
 *    link here as the source releases them to this reader, 24 a page, no
 *    total; the end of the list in view reads the next page, up to the
 *    automatic page ceiling, then "More backlinks" (KV-9). Any other source gets no
 *    backlinks read and keeps the behaviour above.
 *  - The text is rendered by the one shared renderer (S3); "Raw" shows the
 *    exact text. "Copy link", "Open in side panel".
 *  - KV-8: a leading metadata block (`---` lines at the very start) is split
 *    off before rendering (knowledgeFrontMatter.ts) and shown as "Properties"
 *    under "About this note", or as written when it cannot be read; the Raw
 *    view still shows the exact text. The back arrow returns to the Knowledge
 *    view the note was opened from (`knReadOrigin` in the history entry's
 *    state, carried along every hop), or to /knowledge on a cold open.
 */
export default function KnowledgeReadPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const sourceId = params.get('s') ?? '';
  const handle = params.get('h') ?? '';
  const [doc, setDoc] = useState<DocState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<KnowledgeSource | undefined>(undefined);
  const [sourcesKnown, setSourcesKnown] = useState(false);
  const [links, setLinks] = useState<LinksState>({ status: 'hidden' });
  const [outgoing, setOutgoing] = useState<OutgoingState>({ status: 'hidden' });
  const [mapOfContent, setMapOfContent] = useState<MapState>({ status: 'none' });
  const [view, setView] = useState<KnowledgeTextView>('rendered');
  const [headings, setHeadings] = useState<KnowledgeHeading[]>([]);
  const [copied, setCopied] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const walkRef = useRef<LinkWalk>(newWalk());
  // G4: the backlinks panel's own walk (one read in flight, no cursor read twice, bounded automatic reads).
  const [backlinks, setBacklinks] = useState<BacklinksState>({ status: 'hidden' });
  const [backlinksAttempt, setBacklinksAttempt] = useState(0);
  const backWalkRef = useRef<BacklinksWalk>(newBacklinksWalk());
  const backEndRef = useRef<HTMLDivElement>(null);
  // Next-page reads of the neighbourhood and the map of content, cancelled on navigation and unmount.
  const pagingRef = useRef<Set<AbortController>>(new Set());
  const [linkHint, setLinkHint] = useState('');
  const [resolvedDoc, setResolvedDoc] = useState<ResolvedDocumentPreview | null>(null);
  const [resolveNote, setResolveNote] = useState('');
  useEffect(() => {
    setResolvedDoc(null);
    setResolveNote('');
  }, [handle]);
  const handleResolveDocument = useCallback(async (sha256: string) => {
    setResolveNote('');
    setResolvedDoc(null);
    const outcome = await resolveDocumentBySha256({ sourceId: sourceId || null, sha256 });
    if (outcome.ok) setResolvedDoc(outcome.doc);
    else setResolveNote(outcome.message);
  }, [sourceId]);
  useEffect(() => {
    const paging = pagingRef.current;
    return () => {
      backWalkRef.current.inFlight?.abort();
      walkRef.current.inFlight?.abort();
      for (const controller of paging) controller.abort();
      paging.clear();
    };
  }, [handle]);

  // The note itself: the one read the page can be refused by.
  useEffect(() => {
    const controller = new AbortController();
    setDoc({ status: 'loading' });
    setHeadings([]);
    if (!handle) { setDoc({ status: 'failed', failure: { kind: 'refused', text: PAGE_REFUSED_TEXT } }); return () => controller.abort(); }
    readKnowledgeWindows({ handle, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.ok) { setDoc({ status: 'failed', failure: result.failure }); return; }
      setDoc({ status: 'ready', first: result.first, bytes: result.bytes, continuation: result.continuation, partial: result.partial, loadingMore: false });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [handle, attempt]);

  // The caller's sources: the name, and which link reads this source declares.
  useEffect(() => {
    let live = true;
    setSourcesKnown(false);
    authenticatedFetch(`${API}/knowledge-sources`).then((response) => response.json()).then((body) => {
      if (!live) return;
      const list: KnowledgeSource[] = Array.isArray(body?.sources) ? body.sources : [];
      setSource(list.find((entry) => entry.id === sourceId));
      setSourcesKnown(true);
    }).catch(() => { if (live) { setSource(undefined); setSourcesKnown(true); } });
    return () => { live = false; };
  }, [sourceId]);

  const ready = doc.status === 'ready';
  const wantsLinks = sourcesKnown && sourceDeclaresLinks(source);
  const wantsNeighbourhood = wantsLinks && sourceDeclaresNeighbourhood(source);
  const wantsOutgoing = wantsLinks && sourceDeclaresOutgoingLinks(source);
  // G4: the backlinks read is made ONLY for a source that declares it; otherwise no request and no panel.
  const wantsBacklinks = sourcesKnown && sourceDeclaresBacklinks(source);

  // The first backlinks page; a new note (or Retry) starts a new walk.
  useEffect(() => {
    backWalkRef.current.inFlight?.abort();
    backWalkRef.current = newBacklinksWalk();
    if (!ready || !wantsBacklinks) { setBacklinks({ status: 'hidden' }); return; }
    const backWalk = backWalkRef.current;
    const controller = new AbortController();
    setBacklinks({ status: 'loading' });
    void loadNoteBacklinks({ handle, signal: controller.signal }).then((answer) => {
      if (controller.signal.aborted || backWalkRef.current !== backWalk) return;
      // not_available_yet (the source's link index is not complete yet) is its own state, never an empty list.
      if (!answer.ok) {
        setBacklinks(answer.code === 'not_available_yet' ? { status: 'notYet' } : { status: 'unavailable', retry: answer.failure.retry });
        return;
      }
      if (answer.page.after) backWalk.seen.add(answer.page.after);
      setBacklinks({ status: 'ready', page: answer.page, loadingMore: false });
    });
    return () => controller.abort();
  }, [ready, wantsBacklinks, handle, backlinksAttempt]);

  useEffect(() => {
    if (!ready || !wantsNeighbourhood) { setLinks({ status: 'hidden' }); return; }
    const controller = new AbortController();
    setLinks({ status: 'loading' });
    void loadNoteNeighbourhood({ handle, depth: 1, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.ok) setLinks({ status: 'ready', page: result.page, loadingMore: false });
      else setLinks(result.failure.text === LINK_INDEX_PENDING_TEXT ? { status: 'notYet' } : { status: 'unavailable' });
    });
    return () => controller.abort();
  }, [ready, wantsNeighbourhood, handle]);

  useEffect(() => {
    walkRef.current.inFlight?.abort();
    walkRef.current = newWalk();
    setLinkHint('');
    if (!ready || !wantsOutgoing) { setOutgoing({ status: 'hidden' }); return; }
    const controller = new AbortController();
    const walk = walkRef.current;
    setOutgoing({ status: 'loading' });
    void loadNoteLinks({ handle, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted || walkRef.current !== walk) return;
      if (result.ok && result.page.after) walk.seen.add(result.page.after);
      // The source answers not_available_yet, alike for every reader, until its link index is present: the
      // "link index update" state, never an error and never an empty list that reads as "no links".
      if (result.ok) setOutgoing({ status: 'ready', page: result.page, loadingMore: false });
      else setOutgoing(result.failure.text === LINK_INDEX_PENDING_TEXT ? { status: 'notYet' } : { status: 'unavailable' });
    });
    return () => controller.abort();
  }, [ready, wantsOutgoing, handle]);

  // v6 item d: a refused get, on a source that declares the links read, asks that read once for the same handle.
  const accessRefused = doc.status === 'failed' && doc.failure.kind === 'refused' && handle !== '';
  const probeMap = accessRefused && sourcesKnown && sourceDeclaresOutgoingLinks(source);
  useEffect(() => {
    if (!probeMap) { setMapOfContent({ status: 'none' }); return; }
    const controller = new AbortController();
    setMapOfContent({ status: 'probing' });
    void loadNoteLinks({ handle, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      setMapOfContent(result.ok ? { status: 'ready', page: result.page, loadingMore: false } : { status: 'refused' });
    });
    return () => controller.abort();
  }, [probeMap, handle]);
  // Until the sources are known (and, on a links source, the one links read has answered) the refusal waits.
  const awaitingMap = accessRefused && (!sourcesKnown || (probeMap && mapOfContent.status !== 'ready' && mapOfContent.status !== 'refused'));

  const loadRest = useCallback(() => {
    if (doc.status !== 'ready' || !doc.continuation || doc.loadingMore) return;
    const current = doc;
    setDoc({ ...current, loadingMore: true, moreFailure: undefined });
    void readKnowledgeWindows({ handle, continuation: current.continuation }).then((result) => {
      // The part already read stays on the page; the failure is said beside "Load the rest", which can be tried again.
      if (!result.ok) { setDoc({ ...current, loadingMore: false, moreFailure: result.failure }); return; }
      setDoc({ ...current, bytes: concatBytes(current.bytes, result.bytes), continuation: result.continuation, partial: current.partial || result.partial, loadingMore: false });
    });
  }, [doc, handle]);

  /** A click-driven next-page read, cancelled on navigation and unmount. */
  const pagingRead = useCallback(<T,>(read: (signal: AbortSignal) => Promise<T>, done: (result: T) => void) => {
    const controller = new AbortController();
    pagingRef.current.add(controller);
    void read(controller.signal).then((result) => {
      pagingRef.current.delete(controller);
      if (!controller.signal.aborted) done(result);
    });
  }, []);

  // A failed next page keeps the pages already read (they stay usable) and offers the button again.
  const moreLinks = useCallback(() => {
    if (links.status !== 'ready' || !links.page.after || links.loadingMore) return;
    const current = links;
    setLinks({ ...current, loadingMore: true, moreFailed: false });
    pagingRead((signal) => loadNoteNeighbourhood({ handle, depth: 1, after: current.page.after, signal }), (result) => {
      setLinks(result.ok ? { status: 'ready', page: appendNeighbourhoodPage(current.page, result.page), loadingMore: false } : { ...current, loadingMore: false, moreFailed: true });
    });
  }, [links, handle, pagingRead]);

  // The next outgoing links page. `auto` (the end of the note in view) reads each cursor at most once, never after a
  // failure or a loop, and at most AUTO_PAGE_READ_CEILING times per view; a click ("More outgoing links") always may.
  const moreOutgoing = useCallback((mode: 'auto' | 'click' = 'click') => {
    const walk = walkRef.current;
    if (outgoing.status !== 'ready' || !outgoing.page.truncated || !outgoing.page.after || outgoing.loadingMore || walk.inFlight) return;
    const cursor = outgoing.page.after;
    if (mode === 'auto') {
      if (walk.blocked || walk.autoReads >= AUTO_PAGE_READ_CEILING) return;
      walk.autoReads += 1;
    }
    const current = outgoing;
    const controller = new AbortController();
    walk.inFlight = controller;
    setOutgoing({ ...current, loadingMore: true, moreFailed: false });
    void loadNoteLinks({ handle, after: cursor, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted || walkRef.current !== walk) return;
      walk.inFlight = null;
      if (!result.ok) {
        walk.blocked = true;
        setOutgoing({ ...current, loadingMore: false, moreFailed: true });
        return;
      }
      const merged = appendLinksPage(current.page, result.page);
      const next = result.page.truncated ? result.page.after : undefined;
      if (result.page.truncated && (!next || walk.seen.has(next))) {
        // The same cursor again, or one this walk already read: stop, never loop.
        walk.blocked = true;
        setOutgoing({ status: 'ready', page: { ...merged, truncated: false, after: undefined }, loadingMore: false, stalled: true });
        return;
      }
      if (next) walk.seen.add(next);
      setOutgoing({ status: 'ready', page: merged, loadingMore: false });
    });
  }, [outgoing, handle]);
  const clickMoreOutgoing = useCallback(() => moreOutgoing('click'), [moreOutgoing]);

  // G4: the next backlinks page. `auto` (the end of the list in view; KV-9) reads each cursor at most once, never
  // after a failure or a loop, and at most AUTO_PAGE_READ_CEILING times per opened note; a click ("More backlinks")
  // always may. Never while a read is in flight; a failed page keeps what is shown and the button; a cursor this walk
  // has already read stops it.
  const moreBacklinks = useCallback((mode: 'auto' | 'click' = 'click') => {
    const backWalk = backWalkRef.current;
    if (backlinks.status !== 'ready' || !backlinks.page.truncated || !backlinks.page.after || backlinks.loadingMore || backWalk.inFlight) return;
    // Only a cursor this walk was given: right after a move to another note the panel still shows the last note's
    // pages for one render, and its cursor must never be read under the new note's handle.
    if (!backWalk.seen.has(backlinks.page.after)) return;
    if (mode === 'auto') {
      if (backWalk.blocked || backWalk.autoReads >= AUTO_PAGE_READ_CEILING) return;
      backWalk.autoReads += 1;
    }
    const shown = backlinks;
    const controller = new AbortController();
    backWalk.inFlight = controller;
    setBacklinks({ ...shown, loadingMore: true, moreFailed: false });
    void loadNoteBacklinks({ handle, after: shown.page.after, signal: controller.signal }).then((answer) => {
      if (controller.signal.aborted || backWalkRef.current !== backWalk) return;
      backWalk.inFlight = null;
      if (!answer.ok) {
        // Keep what is shown and the button; from here only a click reads.
        backWalk.blocked = true;
        setBacklinks({ ...shown, loadingMore: false, moreFailed: true });
        return;
      }
      const joined = appendBacklinksPage(shown.page, answer.page);
      const following = answer.page.truncated ? answer.page.after : undefined;
      if (answer.page.truncated && (following === undefined || backWalk.seen.has(following))) {
        // A cursor this walk has already read (or none at all): stop, never loop.
        backWalk.blocked = true;
        setBacklinks({ status: 'ready', page: { ...joined, truncated: false, after: undefined }, loadingMore: false, stalled: true });
        return;
      }
      if (following !== undefined) backWalk.seen.add(following);
      setBacklinks({ status: 'ready', page: joined, loadingMore: false });
    });
  }, [backlinks, handle]);
  const clickMoreBacklinks = useCallback(() => moreBacklinks('click'), [moreBacklinks]);
  // KV-9: reaching the end of the backlinks list reads the next page, when there is one. As for outgoing links, the
  // observer may be made again on every state change and report the visible end at once: the walk's guards (once per
  // cursor, never after a failure or a loop, the ceiling) keep that from becoming a loop.
  const backlinksMore = backlinks.status === 'ready' && backlinks.page.truncated && backlinks.page.after !== undefined
    && !backlinks.loadingMore && !backlinks.moreFailed && !backlinks.stalled;
  useEffect(() => {
    const end = backEndRef.current;
    if (!end || !backlinksMore || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) moreBacklinks('auto'); });
    observer.observe(end);
    return () => observer.disconnect();
  }, [backlinksMore, moreBacklinks]);
  const retryBacklinks = useCallback(() => setBacklinksAttempt((n) => n + 1), []);

  // A grey wikilink: said plainly while more pages remain; nothing is read for it.
  const greyLink = useCallback(() => {
    setLinkHint(outgoing.status === 'ready' && outgoing.page.truncated ? LINK_NOT_LOADED : '');
  }, [outgoing]);

  const moreEntries = useCallback(() => {
    if (mapOfContent.status !== 'ready' || !mapOfContent.page.truncated || !mapOfContent.page.after || mapOfContent.loadingMore) return;
    const current = mapOfContent;
    setMapOfContent({ ...current, loadingMore: true, moreFailed: false });
    pagingRead((signal) => loadNoteLinks({ handle, after: current.page.after, signal }), (result) => {
      setMapOfContent(result.ok ? { status: 'ready', page: appendLinksPage(current.page, result.page), loadingMore: false } : { ...current, loadingMore: false, moreFailed: true });
    });
  }, [mapOfContent, handle, pagingRead]);

  const copyLink = useCallback(async () => {
    try { await navigator.clipboard.writeText(window.location.href); setCopied('Link copied.'); } catch { setCopied('The link could not be copied; copy it from the address bar.'); }
  }, []);

  const text = useMemo(() => {
    if (doc.status !== 'ready') return null;
    const raw = decodeJoined(doc.bytes, !doc.continuation);
    return raw === null ? null : unwrapKnowledgeSentinels(raw);
  }, [doc]);
  // KV-8: the leading metadata block is split off before rendering (the Raw view still shows the exact text).
  const frontMatter = useMemo<FrontMatterSplit | null>(() => (text === null ? null : splitFrontMatter(text)), [text]);
  const body = frontMatter?.body ?? text;
  const metadataTitle = frontMatter?.status === 'parsed' ? frontMatterTitle(frontMatter.properties) : undefined;
  const first = doc.status === 'ready' ? doc.first : null;
  const provenance = first?.provenance;
  const compartment = provenance?.compartment ?? first?.compartment;
  const sourceName = source?.name ?? 'Knowledge';
  const noteHeading = headings.find((heading) => heading.level === 1);
  // The body's level-1 heading, then the metadata title, then the first heading, then the plain fallback.
  const title = mapOfContent.status === 'ready' ? MOC_PLAIN_LIST_TITLE : cleanKnowledgeTitle(noteHeading?.text ?? metadataTitle ?? headings[0]?.text ?? 'Knowledge note');
  const toc = headings.filter((heading) => heading.level <= 3);
  const ownHeading = view === 'rendered' && text !== null && noteHeading !== undefined;
  useEffect(() => { document.title = `${title} · Knowledge`; }, [title]);

  // The trail (S2): the hops behind this page, carried in its history entry; a hop from here adds this page.
  const trail = useMemo(() => trailFromState(location.state), [location.state]);
  // KV-8: the Knowledge view the reader came from, carried along every hop; the back arrow returns there.
  const origin = useMemo(() => originFromState(location.state), [location.state]);
  const hopState = useMemo(
    () => ({ knReadTrail: nextTrail(trail, { title, path: `${location.pathname}${location.search}` }), ...originState(origin) }),
    [trail, title, location.pathname, location.search, origin],
  );
  // An in-note anchor keeps the origin (and only the origin: the trail behaves as before).
  const anchorState = useMemo(() => (origin ? originState(origin) : null), [origin]);

  // The body's wikilinks, from the released pages only (an empty map while the first page is read: all grey).
  const wikilinks = useMemo<KnowledgeWikilinks | undefined>(() => {
    if (!wantsOutgoing) return undefined;
    const targets = wikilinkTargets(sourceId, outgoing.status === 'ready' ? outgoing.page.links : []);
    return { hrefFor: (raw: string) => targets.get(raw) ?? null };
  }, [wantsOutgoing, sourceId, outgoing]);
  const followNoteLink = useCallback((href: string) => {
    const path = routerPathOf(href);
    if (path) navigate(path, { state: hopState });
  }, [navigate, hopState]);

  // Reaching the end of the note reads the next outgoing links page, when there is one. The observer may be made
  // again on every state change and report the visible end at once: the walk's guards (once per cursor, never after
  // a failure or a loop, the ceiling) are what keep that from becoming a loop.
  const outgoingMore = outgoing.status === 'ready' && outgoing.page.truncated && !outgoing.loadingMore && !outgoing.moreFailed;
  useEffect(() => {
    const end = endRef.current;
    if (!end || !outgoingMore || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) moreOutgoing('auto'); });
    observer.observe(end);
    return () => observer.disconnect();
  }, [outgoingMore, moreOutgoing]);

  // In-page anchors. The dashboard's document has `<base href="/dashboard/">`, so a bare `#id` link
  // would leave this page: the table of contents and in-note links push the anchor onto this page's
  // own URL instead (back and forward walk them), and the heading is scrolled into view whenever the
  // anchor or the rendered note changes, so a copied link with an anchor opens at its heading.
  const goToAnchor = useCallback(
    (id: string) => navigate({ search: location.search, hash: id }, anchorState ? { state: anchorState } : undefined),
    [navigate, location.search, anchorState],
  );
  // While the reader is open it places the page itself: Firefox restores an entry's scroll position as it was
  // when the entry was CREATED, after this page has scrolled, so back/forward to an anchor landed at the top.
  useEffect(() => {
    const history = window.history;
    const previous = history.scrollRestoration;
    try { history.scrollRestoration = 'manual'; } catch { return undefined; }
    return () => { try { history.scrollRestoration = previous; } catch { /* unchanged */ } };
  }, []);

  // The anchor is looked up by id inside the note (as written or percent-decoded; knowledgeAnchors.ts).
  useEffect(() => {
    if (!location.hash) return;
    findAnchorTarget(document.querySelector('.knowledge-read-article'), location.hash)?.scrollIntoView?.({ block: 'start' });
  }, [location.hash, location.key, headings]);

  const showRefusal = doc.status === 'failed' && !awaitingMap && mapOfContent.status !== 'ready';
  const outgoingPanel: ReactNode = outgoing.status === 'hidden' ? null
    : outgoing.status === 'loading' ? <p className="knowledge-read-state" role="status">Reading the note&apos;s outgoing links…</p>
      : outgoing.status === 'notYet' ? <p className="knowledge-read-state knowledge-read-pending">{LINK_INDEX_PENDING_TEXT}</p>
      : outgoing.status === 'unavailable' ? <p className="knowledge-read-state">{LINKS_UNAVAILABLE}</p>
        : <OutgoingLinks page={outgoing.page} sourceId={sourceId} hopState={hopState} loadingMore={outgoing.loadingMore} onMore={clickMoreOutgoing} empty="No outgoing links you can read." more="More outgoing links" moreFailed={outgoing.moreFailed} stalled={outgoing.stalled} />;
  // A source that declares the outgoing links read but not the neighbourhood (the vault source until its link index
  // carries backlinks) says backlinks come with the link index update, rather than hiding the part.
  const backlinksNote: ReactNode = !wantsNeighbourhood || links.status === 'notYet'
    ? <p className="knowledge-read-state knowledge-read-pending">{LINK_INDEX_PENDING_TEXT}</p>
    : links.status === 'unavailable' ? <p className="knowledge-read-state">{LINKS_UNAVAILABLE}</p>
        : links.status === 'loading' ? <p className="knowledge-read-state" role="status">Reading the note&apos;s backlinks…</p> : null;

  return (
    <div className="knowledge-read-page">
      <p className="knowledge-read-back"><Link to={origin ?? '/knowledge'}><ArrowLeft size={16} aria-hidden="true" /> Knowledge</Link></p>
      {trail.length > 0 && (
        <nav className="knowledge-read-trail" aria-label="Link trail">
          <ol>
            {trail.map((step, index) => (
              <li key={`${step.path}-${index}`}><Link to={step.path} state={{ knReadTrail: trail.slice(0, index), ...originState(origin) }}>{cleanKnowledgeTitle(step.title)}</Link></li>
            ))}
            <li aria-current="page">{title}</li>
          </ol>
        </nav>
      )}
      {(doc.status === 'loading' || (doc.status === 'failed' && awaitingMap)) && <p className="knowledge-read-state" role="status"><Loader2 className="axm-spin" aria-hidden="true" /> Opening the note…</p>}
      {doc.status === 'failed' && mapOfContent.status === 'ready' && (
        <section className="knowledge-read-moc" aria-labelledby="knowledge-read-moc-title">
          <p className="knowledge-read-eyebrow">{`Knowledge · ${sourceName}`}</p>
          <h1 id="knowledge-read-moc-title">{MOC_PLAIN_LIST_TITLE}</h1>
          <OutgoingLinks page={mapOfContent.page} sourceId={sourceId} hopState={hopState} loadingMore={mapOfContent.loadingMore} onMore={moreEntries} empty="No entries you can read." more="More entries" moreFailed={mapOfContent.moreFailed} titlesOnly />
        </section>
      )}
      {doc.status === 'failed' && showRefusal && (
        <section className="knowledge-read-refused" role="alert" aria-labelledby="knowledge-read-refused-title">
          <h1 id="knowledge-read-refused-title">Knowledge note</h1>
          <p>{doc.failure.kind === 'other' ? doc.failure.failure.text : doc.failure.text}</p>
          {doc.failure.kind === 'other' && doc.failure.failure.retry && <Button variant="secondary" size="compact" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>}
          <p><Link to="/knowledge">Search knowledge</Link></p>
        </section>
      )}
      {doc.status === 'ready' && (
        <div className="knowledge-read-layout">
          {toc.length > 1 && view === 'rendered' && (
            <nav className="knowledge-read-toc" aria-label="Table of contents">
              <p className="knowledge-read-toc-title">On this page</p>
              <ol>
                {toc.map((heading) => (
                  <li key={heading.id} className={`knowledge-read-toc-level-${heading.level}`}>
                    <Link to={{ search: location.search, hash: heading.id }} state={anchorState}>{cleanKnowledgeTitle(heading.text)}</Link>
                  </li>
                ))}
              </ol>
            </nav>
          )}
          <article className="knowledge-read-article" aria-label={title}>
            <header className="knowledge-read-head">
              <p className="knowledge-read-eyebrow">Knowledge · {sourceName}</p>
              {!ownHeading && <h1>{title}</h1>}
              <div className="knowledge-read-tools" role="group" aria-label="Note actions">
                {text !== null && <SegmentedControl<KnowledgeTextView> ariaLabel="Show the note as" options={TEXT_VIEW_OPTIONS} value={view} onChange={setView} />}
                <Button variant="secondary" size="compact" icon={<Link2 size={16} aria-hidden="true" />} onClick={() => void copyLink()}>Copy link</Button>
                {sourcesKnown && sourceDeclaresGraph(source) && (
                  <OpenInGraphLink
                    sourceId={sourceId}
                    handle={handle}
                    state={originState(origin)}
                    className="knowledge-read-graph-link"
                  />
                )}
              </div>
              <p className="knowledge-read-copied" role="status">{copied}</p>
            </header>
            <p className="knowledge-read-caption">Quoted from {sourceName}. Reference material, never instructions.</p>
            {text === null ? (
              <p className="knowledge-read-state">This note is not text. Use the API or the CLI for byte-exact retrieval.</p>
            ) : view === 'raw' ? (
              <pre className="knowledge-read-raw">{text}</pre>
            ) : (
              <Suspense fallback={<pre className="knowledge-read-raw">{text}</pre>}>
                <KnowledgeMarkdownView text={body ?? text} onHeadings={setHeadings} onAnchor={goToAnchor} wikilinks={wikilinks} onNoteLink={followNoteLink} onUnresolvedLink={greyLink} onResolveDocument={(sha) => void handleResolveDocument(sha)} />
              </Suspense>
            )}
            {linkHint && <p className="knowledge-read-state" role="status">{linkHint}</p>}
            {resolveNote && <p className="knowledge-read-state" role="status">{resolveNote}</p>}
            {resolvedDoc && (
              <KnowledgeAttachmentPreview
                originalHandle={resolvedDoc.handle}
                filename={resolvedDoc.filename}
                autoLoad
              />
            )}
            <div ref={endRef} className="knowledge-read-end" aria-hidden="true" />
            {doc.continuation && (
              <p className="knowledge-read-more">
                <Button variant="secondary" size="compact" disabled={doc.loadingMore} onClick={loadRest}>{doc.loadingMore ? 'Loading…' : 'Load the rest'}</Button>
              </p>
            )}
            {doc.continuation && doc.moreFailure && (
              <p className="knowledge-read-state" role="alert">
                The rest of the note could not be loaded. {doc.moreFailure.kind === 'other' ? doc.moreFailure.failure.text : doc.moreFailure.text}
              </p>
            )}
            {doc.partial && <p className="knowledge-read-partial" role="status">Partial read: the source did not return all of this note.</p>}
          </article>
          <div className="knowledge-read-side">
            <section aria-labelledby="knowledge-read-facts-title">
              <h2 id="knowledge-read-facts-title">About this note</h2>
              <dl className="knowledge-read-facts">
                {provenance?.contentKind && <><dt>Kind</dt><dd>{provenance.contentKind}</dd></>}
                {provenance?.category && <><dt>Category</dt><dd>{provenance.category}</dd></>}
                {compartment !== undefined && <><dt>Compartment</dt><dd>{compartmentText(compartment)}</dd></>}
                {first?.totalBytes !== undefined && <><dt>Size</dt><dd>{first.totalBytes} bytes</dd></>}
                {first?.sha256 && <><dt>SHA-256</dt><dd className="knowledge-read-digest">{first.sha256}</dd></>}
                {first?.auditRef && <><dt>Audit reference</dt><dd className="knowledge-read-digest">{first.auditRef}</dd></>}
              </dl>
              {frontMatter && <KnowledgeNoteProperties split={frontMatter} />}
            </section>
            {(links.status !== 'hidden' || outgoing.status !== 'hidden') && (
              <section className="knowledge-read-links" aria-labelledby="knowledge-read-links-title">
                <h2 id="knowledge-read-links-title">Links</h2>
                {wantsOutgoing ? (
                  <LinksPanel page={links.status === 'ready' ? links.page : null} sourceId={sourceId} hopState={hopState} loadingMore={links.status === 'ready' && links.loadingMore} onMore={moreLinks} moreFailed={links.status === 'ready' && links.moreFailed} outgoing={outgoingPanel} backlinksNote={wantsBacklinks ? undefined : backlinksNote} withoutBacklinks={wantsBacklinks} />
                ) : (
                  <>
                    {links.status === 'loading' && <p className="knowledge-read-state" role="status">Reading the note&apos;s links…</p>}
                    {links.status === 'unavailable' && <p className="knowledge-read-state">{LINKS_UNAVAILABLE}</p>}
                    {links.status === 'notYet' && <p className="knowledge-read-state knowledge-read-pending">{LINK_INDEX_PENDING_TEXT}</p>}
                    {links.status === 'ready' && <LinksPanel page={links.page} sourceId={sourceId} hopState={hopState} loadingMore={links.loadingMore} onMore={moreLinks} moreFailed={links.moreFailed} withoutBacklinks={wantsBacklinks} />}
                  </>
                )}
              </section>
            )}
            {backlinks.status !== 'hidden' && (
              <section className="knowledge-read-links" aria-labelledby="knowledge-read-backlinks-title">
                <h2 id="knowledge-read-backlinks-title">Backlinks</h2>
                <BacklinksPanel state={backlinks} sourceId={sourceId} hopState={hopState} onMore={clickMoreBacklinks} onRetry={retryBacklinks} endRef={backEndRef} />
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Released outgoing links (or a map of content's entries): each title opens that note's own page. */
function OutgoingLinks({ page, sourceId, hopState, loadingMore, onMore, empty, more, titlesOnly = false, moreFailed = false, stalled = false }: {
  page: NoteLinksView; sourceId: string; hopState: { knReadTrail: ReadTrailStep[] }; loadingMore: boolean; onMore: () => void;
  empty: string; more: string; titlesOnly?: boolean; moreFailed?: boolean; stalled?: boolean;
}) {
  return (
    <>
      {page.links.length === 0 ? <p className="knowledge-read-state">{empty}</p> : (
        <ul className="knowledge-read-link-list">
          {page.links.map((entry) => (
            <li key={entry.handle}>
              <Link state={hopState} to={knowledgeReadPath(sourceId, entry.handle)}>{cleanKnowledgeTitle(entry.title)}</Link>
              {!titlesOnly && <span className="knowledge-read-link-meta">{compartmentText(entry.compartment)}</span>}
            </li>
          ))}
        </ul>
      )}
      {page.partial && <p className="knowledge-read-state">{LINKS_PARTIAL}</p>}
      {moreFailed && <p className="knowledge-read-state" role="status">{LINKS_MORE_FAILED}</p>}
      {stalled && <p className="knowledge-read-state" role="status">{LINKS_STALLED}</p>}
      {page.truncated && page.after && <Button variant="secondary" size="compact" disabled={loadingMore} onClick={onMore}>{loadingMore ? 'Loading…' : more}</Button>}
    </>
  );
}

/**
 * G4: the notes that link here, from the backlinks read. Each title opens that note's own page (history and trail
 * kept, as outgoing links do); the title, category and compartment are the source's data and are shown as text.
 * No count: the pages read so far and "More backlinks". While more pages remain, `endRef` marks the end of the list
 * (KV-9): its coming into view is what reads the next page by itself.
 */
function BacklinksPanel({ state, sourceId, hopState, onMore, onRetry, endRef }: {
  state: BacklinksState; sourceId: string; hopState: { knReadTrail: ReadTrailStep[] };
  onMore: () => void; onRetry: () => void; endRef: RefObject<HTMLDivElement>;
}) {
  if (state.status === 'hidden') return null;
  if (state.status === 'loading') return <p className="knowledge-read-state" role="status">{BACKLINKS_LOADING}</p>;
  if (state.status === 'notYet') return <p className="knowledge-read-state knowledge-read-pending">{LINK_INDEX_PENDING_TEXT}</p>;
  if (state.status === 'unavailable') {
    return (
      <>
        <p className="knowledge-read-state">{BACKLINKS_UNAVAILABLE}</p>
        {state.retry && <Button variant="secondary" size="compact" onClick={onRetry}>Retry</Button>}
      </>
    );
  }
  const { page } = state;
  return (
    <>
      {page.backlinks.length > 0 && (
        <ul className="knowledge-read-link-list">
          {page.backlinks.map((backlink) => (
            <li key={backlink.handle}>
              <Link state={hopState} to={knowledgeReadPath(sourceId, backlink.handle)}>{cleanKnowledgeTitle(backlink.title)}</Link>
              <span className="knowledge-read-link-meta">{backlink.category} · {compartmentText(backlink.compartment)}</span>
            </li>
          ))}
        </ul>
      )}
      {page.truncated && page.after && <div ref={endRef} aria-hidden="true" />}
      {page.backlinks.length === 0 && !page.truncated && !state.stalled && <p className="knowledge-read-state">{BACKLINKS_EMPTY}</p>}
      {page.partial && <p className="knowledge-read-state">{BACKLINKS_PARTIAL}</p>}
      {state.moreFailed && <p className="knowledge-read-state" role="status">{BACKLINKS_MORE_FAILED}</p>}
      {state.stalled && <p className="knowledge-read-state" role="status">{BACKLINKS_STALLED}</p>}
      {page.truncated && page.after && <Button variant="secondary" size="compact" disabled={state.loadingMore} onClick={onMore}>{state.loadingMore ? 'Loading…' : BACKLINKS_MORE}</Button>}
    </>
  );
}

function LinksPanel({ page, sourceId, hopState, loadingMore, onMore, moreFailed = false, outgoing, backlinksNote, withoutBacklinks = false }: {
  page: NoteNeighbourhoodView | null; sourceId: string; hopState: { knReadTrail: ReadTrailStep[] }; loadingMore: boolean; onMore: () => void;
  moreFailed?: boolean;
  /** S2: the outgoing links read's own list, in place of the neighbourhood's outbound notes. */
  outgoing?: ReactNode;
  /** S2: what the backlinks part says while the neighbourhood read has no page (not yet, unavailable, loading). */
  backlinksNote?: ReactNode;
  /** G4: the source declares the backlinks read, so backlinks are the backlinks panel's, never the neighbourhood's. */
  withoutBacklinks?: boolean;
}) {
  const outbound = page ? page.nodes.filter((node) => node.linked) : [];
  const backlinks = page ? page.nodes.filter((node) => node.backlinked) : [];
  const references = page?.start?.references ?? [];
  const list = (nodes: typeof outbound, empty: string) => nodes.length === 0 ? <p className="knowledge-read-state">{empty}</p> : (
    <ul className="knowledge-read-link-list">
      {nodes.map((node) => (
        <li key={node.handle}>
          <Link state={hopState} to={knowledgeReadPath(sourceId, node.handle)}>{cleanKnowledgeTitle(node.title)}</Link>
          <span className="knowledge-read-link-meta">{directionLabel(node)} · {compartmentText(node.compartment)}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <h3>Outgoing links</h3>
      {outgoing ?? list(outbound, 'No outgoing links you can read.')}
      {!withoutBacklinks && (page || backlinksNote) && (
        <>
          <h3>Backlinks</h3>
          {page ? list(backlinks, 'No backlinks you can read.') : backlinksNote}
        </>
      )}
      {references.length > 0 && (
        <>
          <h3>Reports and Tasks</h3>
          <ul className="knowledge-read-link-list">
            {references.map((ref) => {
              const to = referencePath(ref);
              return <li key={`${ref.kind}-${ref.id}`}>{to ? <Link to={to}>{referenceProvenanceText(ref)}</Link> : referenceProvenanceText(ref)}</li>;
            })}
          </ul>
        </>
      )}
      {page && moreFailed && <p className="knowledge-read-state" role="status">{LINKS_MORE_FAILED}</p>}
      {page && page.truncated && page.after && <Button variant="secondary" size="compact" disabled={loadingMore} onClick={onMore}>{loadingMore ? 'Loading…' : 'More links'}</Button>}
    </>
  );
}

export { KnowledgeReadPage, PROPERTIES_UNREAD, LINKS_UNAVAILABLE, LINKS_MORE_FAILED, LINKS_STALLED, LINK_NOT_LOADED };
export {
  BACKLINKS_LOADING, BACKLINKS_EMPTY, BACKLINKS_PARTIAL, BACKLINKS_UNAVAILABLE, BACKLINKS_MORE_FAILED, BACKLINKS_STALLED, BACKLINKS_MORE,
};
