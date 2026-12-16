import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { UNSAFE_LocationContext, useParams } from 'react-router-dom';
import { useInsideMainLandmark } from '../contexts/MainLandmarkContext';
import { authenticatedFetch } from '../utils/auth';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { formatDateTime } from '../utils/dateFormat';
import { ChevronDown, ChevronUp, Search } from 'lucide-react';
import { Button } from '../components/Button';
import { PageHeader } from '../components/ui/PageHeader';
import { ChipPopover, InfoTip, ToggleChip } from '../components/ui/ChipPopover';
import { SegmentedControl, type SegmentedOption } from '../components/ui/SegmentedControl';
import { RequestChangeButton } from '../components/approvals/RequestChangeDialog';
import { KnowledgeReader, type KnowledgeReaderItem } from '../components/knowledge/KnowledgeReader';
import { KnowledgeNoteEditor } from '../components/knowledge/KnowledgeNoteEditor';
import { writableNoteSourcesOf } from '../components/knowledge/knowledgeNoteWrite';
import { KnowledgeDocumentUpload } from '../components/knowledge/KnowledgeDocumentUpload';
import { uploadableDocumentSourcesOf } from '../components/knowledge/knowledgeDocumentUpload';
import { KnowledgeStatus } from '../components/knowledge/KnowledgeStatus';
import { KnowledgeSources } from '../components/knowledge/KnowledgeSources';
import { KnowledgeAccess } from '../components/knowledge/KnowledgeAccess';
import { KnowledgeNotes } from '../components/knowledge/KnowledgeNotes';
import { KnowledgeBrowse, type BrowseFilters } from '../components/knowledge/KnowledgeBrowse';
import { originState } from '../components/knowledge/knowledgeRead';
import { OpenInGraphLink } from '../components/knowledge/OpenInGraphLink';
import { KnowledgeVaultGraphTab } from '../components/knowledge/KnowledgeVaultGraphTab';
import { KnowledgeOverviewTab } from '../components/knowledge/KnowledgeOverviewTab';
import { KnowledgeRepositoriesTab } from '../components/knowledge/KnowledgeRepositoriesTab';
import { graphTabSourcesOf, sourceDeclaresGraph } from '../components/knowledge/knowledgeGraph';
import { accessTabViewer } from '../components/knowledge/knowledgeAccess';
import { noteSourcesOf } from '../components/knowledge/knowledgeNotes';
import { browseSourcesOf } from '../components/knowledge/knowledgeBrowse';
import { appendSearchRecord, type KnowledgeSearchRecord } from '../components/knowledge/knowledgeStatus';
import {
  clearKnowledgeSessionCacheEntry, formatRestoredTime, isValidPrincipalId, markKnowledgeHandleOpened,
  readKnowledgeSessionCache, readOpenedKnowledgeHandles, updateKnowledgeSessionScrollY, writeKnowledgeSessionCache,
} from '../components/knowledge/knowledgeSessionCache';
import {
  KNOWLEDGE_LIMIT_PER_SOURCE, KNOWLEDGE_LIMIT_PER_SOURCE_MAX, NO_CLOSE_MATCH_TEXT,
  OUTCOME_TEXT, answerNoCloseMatch, answerOutcome, boardRecoveryWords, classifyKnowledgeFailure, compartmentText, emptyAnswerText, explainHit, failureMessage,
  groupMatchView, interleaveKnowledgeGroups, matchView, mergeScopedRetryAnswer, ratingView, resultsCountText, retryableIncompleteSourceIds,
  sourceCompartmentsText, sourceStates, unreachableFailure,
  type KnowledgeAnswer, type KnowledgeFailure, type KnowledgeHit, type KnowledgeSource,
} from '../components/knowledge/knowledgeModel';
import { cleanKnowledgeSnippet, cleanKnowledgeTitle } from '../components/knowledge/knowledgeSentinels';
import './KnowledgePage.css';
const API = import.meta.env.VITE_API_BASE_URL || '/api';
type Answer = KnowledgeAnswer;
/**
 * F14 line 3 (design ratified as E497): the page's tabs. Search is the console
 * of line 1 and its status panel (line 2); Sources lists the sources and how
 * reachable each is; Access (slice F14-3b, choice C4) shows who may use each
 * source, to administrators and Project owners only. The Notes tab of the
 * design arrives with its own slice. All search state lives in the page, so a
 * visit to another tab and back leaves the query, the answer and the status log
 * as they were.
 */
type KnowledgeTab = 'overview' | 'search' | 'sources' | 'repositories' | 'access' | 'notes' | 'graph';
const KNOWLEDGE_TAB_OPTIONS: Array<SegmentedOption<KnowledgeTab>> = [
  { value: 'overview', label: 'Overview' },
  { value: 'search', label: 'Search' },
  { value: 'sources', label: 'Sources' },
  { value: 'repositories', label: 'Repositories' },
];
const ACCESS_TAB_OPTION: SegmentedOption<KnowledgeTab> = { value: 'access', label: 'Access' };
const NOTES_TAB_OPTION: SegmentedOption<KnowledgeTab> = { value: 'notes', label: 'Notes' };
const GRAPH_TAB_OPTION: SegmentedOption<KnowledgeTab> = { value: 'graph', label: 'Graph' };
/**
 * Knowledge views slice S4: inside the Notes tab, Browse (sources that declare
 * the note list read) and the neighbourhood explorer (sources that declare the
 * neighbourhood read). A source declaring neither is in neither.
 */
type NotesView = 'browse' | 'explore';
const NOTES_VIEW_OPTIONS: Array<SegmentedOption<NotesView>> = [
  { value: 'browse', label: 'Browse' },
  { value: 'explore', label: 'Maps and links' },
];
type ResultsView = 'combined' | 'by-source';
const RESULTS_VIEW_OPTIONS: Array<SegmentedOption<ResultsView>> = [
  { value: 'combined', label: 'Combined' },
  { value: 'by-source', label: 'By source' },
];
/**
 * KV-8: the view is addressable, so a note opened from it can return to it. `?tab=sources|notes` opens that tab
 * (`?tab=access` keeps its own path below, and a tab the viewer is not shown falls back to Search as before);
 * inside Notes, `view=explore` opens "Maps and links", and Browse carries its list's choices (`source`, `show`,
 * `area`, `order`), each checked by the list before it is used. Defaults are left out. Nothing else is carried:
 * the search query and answer, the explorer's filters and walk, and the pages already read stay in this page.
 */
type BrowseChoices = Partial<Record<keyof BrowseFilters, string>>;
export interface SearchChoices {
  q?: string;
  sources?: readonly string[];
  kinds?: readonly string[];
  categories?: readonly string[];
  archive?: boolean;
  superseded?: boolean;
}
const VALID_SEARCH_KINDS = new Set(['code', 'docs', 'data']);
const tabFromAddress = (value: string | null): KnowledgeTab => (value === 'overview' || value === 'sources' || value === 'repositories' || value === 'notes' || value === 'graph' ? value : 'search');
export function knowledgeViewSearch(tab: KnowledgeTab, notesView: NotesView, browse: BrowseChoices, search?: SearchChoices, graphSourceId?: string, overviewSourceId?: string): string {
  const params = new URLSearchParams();
  if (tab !== 'search') params.set('tab', tab);
  if (tab === 'search' && search?.q) {
    params.set('q', search.q);
    if (search.sources && search.sources.length > 0) params.set('sources', search.sources.join(','));
    if (search.kinds && search.kinds.length > 0 && search.kinds.join(',') !== 'code,docs,data') params.set('kinds', search.kinds.join(','));
    if (search.categories && search.categories.length > 0) params.set('categories', search.categories.join(','));
    if (search.archive) params.set('archive', '1');
    if (search.superseded) params.set('superseded', '1');
  }
  if (tab === 'notes') {
    if (notesView === 'explore') params.set('view', 'explore');
    else {
      if (browse.sourceId) params.set('source', browse.sourceId);
      if (browse.show && browse.show !== 'moc') params.set('show', browse.show);
      if (browse.area) params.set('area', browse.area);
      if (browse.order && browse.order !== 'title') params.set('order', browse.order);
    }
  }
  if (tab === 'graph' && graphSourceId) params.set('source', graphSourceId);
  if (tab === 'overview' && overviewSourceId && overviewSourceId !== 'all') params.set('source', overviewSourceId);
  const text = params.toString();
  return text ? `?${text}` : '';
}
function searchChoicesFrom(params: URLSearchParams): SearchChoices {
  const tabParam = params.get('tab');
  if (tabParam && tabParam !== 'search') return {};
  const q = params.get('q') ?? '';
  if (!q) return {};
  const sourcesRaw = params.get('sources');
  const sources = sourcesRaw ? sourcesRaw.split(',').filter(Boolean) : undefined;
  const kindsRaw = params.get('kinds');
  const kindsParsed = kindsRaw ? kindsRaw.split(',').filter((k) => VALID_SEARCH_KINDS.has(k)) : undefined;
  const kinds = kindsParsed && kindsParsed.length > 0 ? kindsParsed : undefined;
  const categoriesRaw = params.get('categories');
  const categories = categoriesRaw ? categoriesRaw.split(',').filter(Boolean) : undefined;
  const archive = params.get('archive') === '1' ? true : undefined;
  const superseded = params.get('superseded') === '1' ? true : undefined;
  return { q, ...(sources ? { sources } : {}), ...(kinds ? { kinds } : {}), ...(categories ? { categories } : {}), ...(archive ? { archive } : {}), ...(superseded ? { superseded } : {}) };
}
function browseChoicesFrom(params: URLSearchParams): BrowseChoices {
  const choices: BrowseChoices = {};
  for (const [key, name] of [['sourceId', 'source'], ['show', 'show'], ['area', 'area'], ['order', 'order']] as const) {
    const value = params.get(name);
    if (value) choices[key] = value;
  }
  return choices;
}
interface SearchBodyChoices {
  q: string;
  kinds: string[];
  allSources: boolean;
  selected: string[];
  allCategories: boolean;
  categories: string[];
  includeArchive: boolean;
  includeSuperseded: boolean;
}
/**
 * The one `/knowledge-queries` body this page sends, for the search and again
 * (narrowed to one source, at the per-source maximum) for "Show more from
 * <source>" (E1191 S-KN-RESULTS).
 */
function knowledgeSearchBody(c: SearchBodyChoices): Record<string, unknown> {
  return { protocol_version: 2, q: c.q, kinds: c.kinds, ...(!c.allSources ? { sources: c.selected } : {}), ...(!c.allCategories ? { categories: c.categories } : {}), includeArchive: c.includeArchive, ...(c.includeSuperseded ? { includeSuperseded: true } : {}), limitPerSource: KNOWLEDGE_LIMIT_PER_SOURCE, timeoutMs: 8000 };
}
const knowledgeTabId = (tab: KnowledgeTab): string => `knowledge-tab-${tab}`;
const knowledgePanelId = (tab: KnowledgeTab): string => `knowledge-panel-${tab}`;
const KNOWLEDGE_TAB_IDS = { tabId: knowledgeTabId, panelId: knowledgePanelId };
/**
 * Card 40e0e542 (owner ruling E127 (5)): the "Include archive" choice is
 * remembered per Account in this browser, under one key per principal, and
 * nothing is stored on the server. Storage that is unavailable or refuses a
 * write leaves the default: current knowledge only.
 */
export const KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX = 'knowledge-include-archive:';
function readIncludeArchive(key:string):boolean { try { return localStorage.getItem(key)==='1'; } catch { return false; } }
function writeIncludeArchive(key:string,value:boolean):void { try { localStorage.setItem(key,value?'1':'0'); } catch { /* private mode or quota: the choice lasts this page only */ } }
/**
 * Card 40e0e542 (rider): the coverage line, true in each situation the record
 * describes - the same four cases as the MCP sentence, in the page's words
 * (here the checkbox, not a parameter, is the opt-in). `archive.declaredBy`
 * names the consulted sources that declare an archive.
 */
function scopeLine(cov:Answer['coverage']):string {
  const declaredBy=cov.archive?.declaredBy??[];
  if(!declaredBy.length)return 'Searched: current knowledge (no consulted source declares an archive).';
  if(!cov.archive?.included)return 'Searched: current knowledge; archive excluded.';
  if(declaredBy.every(id=>cov.refusedBySource.includes(id)))return 'Scope requested: current knowledge and the archive; the archive sources refused.';
  return 'Searched: current knowledge and the archive.';
}
/** A failed knowledge request, classified once by the shared failure map. */
class KnowledgeRequestError extends Error {
  constructor(readonly failure:KnowledgeFailure){super(failureMessage(failure));}
}
/**
 * One call to a governed knowledge route. A failure goes through the ONE map
 * the reader uses too (knowledgeModel.ts classifyKnowledgeFailure): the
 * caller's own input in the core's words, an access refusal as one sentence
 * that names no cause, a service that cannot answer now with Retry, anything
 * else as a generic failure with Retry. An answer that is not JSON at all (a
 * proxy page, a dropped connection) is the service being unreachable, and is
 * said so rather than shown as a parse error. The audit reference is kept in
 * either form the core mints.
 */
async function api(path:string, body?:unknown, signal?:AbortSignal) {
  let response:Response;
  try { response = await authenticatedFetch(API+path, body ? { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body), ...(signal?{signal}:{}) } : {}); } catch { throw new KnowledgeRequestError(unreachableFailure()); }
  let value:any;
  try { value=await response.json(); } catch { throw new KnowledgeRequestError(unreachableFailure()); }
  if (!response.ok) throw new KnowledgeRequestError(classifyKnowledgeFailure(response.status, value, 'search'));
  return value;
}
function failureOf(caught:unknown):KnowledgeFailure {
  return caught instanceof KnowledgeRequestError ? caught.failure : classifyKnowledgeFailure(0, null, 'search');
}
/**
 * THE KNOWLEDGE SEARCH CONSOLE (card 1fd5de08, line 1; absorbed card f580cf50 items
 * 2084723, 2084724 and 2084727).
 *
 * The core's knowledge search surface over the governed routes the MCP tools
 * use - `GET /knowledge-sources`, `POST /knowledge-queries`,
 * `GET /knowledge-contents` - with no new authority: the caller's grants and
 * compartments decide in the core, which filters before it answers. The page
 * shows what came back and nothing else: each source's results in the
 * source's own order with its score, an explain view built from the fields
 * the core returned, the coverage record (complete, partial, unavailable,
 * refused, skipped) and the shared side-panel reader for the cited revision.
 *
 * Line 2 adds the status panel below the results (components/knowledge/
 * KnowledgeStatus.tsx): how the caller's sources answered the searches run on
 * this page, made from the same list and answers, with no request of its own.
 */
export function KnowledgePage() {
  // KV-8: the address the page was opened at (read once; the page writes it back as the view changes).
  const { repositoryId: routeRepositoryId } = useParams<{ repositoryId?: string }>();
  const routerLocation=useContext(UNSAFE_LocationContext);
  const [address]=useState(()=>new URLSearchParams(routerLocation?.location.search||(typeof window!=='undefined'?window.location.search:'')));
  const initialSearch=useMemo(()=>searchChoicesFrom(address),[address]);
  const [sources,setSources]=useState<KnowledgeSource[]>([]),[loaded,setLoaded]=useState(false),[q,setQ]=useState(()=>initialSearch.q??'');
  const [selected,setSelected]=useState<string[]>(()=>initialSearch.sources?[...initialSearch.sources]:[]),[kinds,setKinds]=useState(()=>initialSearch.kinds?[...initialSearch.kinds]:['code','docs','data']),[categories,setCategories]=useState<string[]>(()=>initialSearch.categories?[...initialSearch.categories]:[]);
  const [allSources,setAllSources]=useState(()=>!initialSearch.sources),[allCategories,setAllCategories]=useState(()=>!initialSearch.categories);
  const [submittedSearch,setSubmittedSearch]=useState<SearchChoices>(()=>initialSearch);
  const [restoredAt,setRestoredAt]=useState<number|null>(null);
  const [openedTick,setOpenedTick]=useState(0);
  const [originalAnswer,setAnswer]=useState<Answer|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [retryable,setRetryable]=useState<null|'list'|'search'>(null),[listAttempt,setListAttempt]=useState(0);
  const fail=(caught:unknown,which:'list'|'search')=>{const failure=failureOf(caught);setError(failureMessage(failure));setRetryable(failure.retry?which:null);};
  const [askedQuery,setAskedQuery]=useState(()=>initialSearch.q??'');
  const [explained,setExplained]=useState<Set<string>>(()=>new Set());
  const [reading,setReading]=useState<KnowledgeReaderItem|null>(null);
  const [noteEditorOpen,setNoteEditorOpen]=useState(false);
  const [uploadOpen,setUploadOpen]=useState(false);
  // Line 2 (the status panel): every search run on this page, its answer or its
  // failure, in memory only. A reload starts it again; nothing is stored.
  const [searchLog,setSearchLog]=useState<KnowledgeSearchRecord[]>([]);
  const [tab,setTab]=useState<KnowledgeTab>(()=>routeRepositoryId ? 'repositories' : tabFromAddress(address.get('tab')));
  const [workspaceMaximized,setWorkspaceMaximized]=useState(false);
  useEffect(()=>{if(tab!=='graph')setWorkspaceMaximized(false);},[tab]);
  // Source status is collapsed until the reader opens it. It stays mounted, hidden, so its own state (the recorded figures) survives a collapse.
  const [statusOpen,setStatusOpen]=useState(false);
  const [resultsView,setResultsView]=useState<ResultsView>('combined');
  const { me, scopes, loading: meLoading }=useMyPrincipal();
  const principalId=me?.id??null;
  const searchActor=principalId===null?null:JSON.stringify([principalId,me?.role,scopes]);
  const answerActor=useRef<string|null>(null);
  type BoardSearch={actor:string;sourceId:string;word:string;status:'searching'|'ready'|'failed';answer?:Answer};
  const [localBoardSearch,setLocalBoardSearch]=useState<BoardSearch|null>(null);
  const [boardWord,setBoardWord]=useState('');
  const boardRequest=useRef<AbortController|null>(null);
  const searchRequest=useRef<AbortController|null>(null);
  const scopedRetryRequest=useRef<AbortController|null>(null);
  const moreRequest=useRef<AbortController|null>(null);
  const boardSessionOpen=useRef(false);
  const boardSearch=tab==='search'&&localBoardSearch?.actor===searchActor?localBoardSearch:null;
  const answer=boardSearch?boardSearch.answer??null:originalAnswer;
  const resultQuery=boardSearch?.word??askedQuery;
  const boardHeading=useRef<HTMLHeadingElement>(null);
  const boardWordSelect=useRef<HTMLSelectElement>(null);
  const returnToWordChoice=useRef(false);
  const showingBoardSearch=boardSearch!==null;
  useEffect(()=>{
    if(showingBoardSearch)boardHeading.current?.focus();
    else if(returnToWordChoice.current){returnToWordChoice.current=false;boardWordSelect.current?.focus();}
  },[showingBoardSearch]);
  useEffect(()=>{
    searchGeneration.current+=1;
    setBusy(false);setMoreBusy(null);setLocalBoardSearch(null);setBoardWord('');setScopedRetryBusy(false);setScopedRetryError('');
    if(boardSessionOpen.current){boardSessionOpen.current=false;setReading(null);setExplained(new Set());}
    return ()=>{
      boardRequest.current?.abort();boardRequest.current=null;
      searchRequest.current?.abort();searchRequest.current=null;
      scopedRetryRequest.current?.abort();scopedRetryRequest.current=null;
      moreRequest.current?.abort();moreRequest.current=null;
    };
  },[searchActor,tab]);
  const openedHandles=useMemo(()=>(isValidPrincipalId(principalId)?readOpenedKnowledgeHandles(principalId):new Set<string>()),[principalId,openedTick]);
  // F14-3b (section 3.2, C4): the Access tab is shown to an administrator, and to
  // a Project owner once the core has said so; nobody else is asked anything.
  const [accessViewer,setAccessViewer]=useState<'administrator'|'owner'|null>(null);
  useEffect(()=>{let live=true;if(!me||!loaded){setAccessViewer(null);return;}
    void accessTabViewer({role:me.role,scopes,sources}).then(v=>{if(live)setAccessViewer(v);}).catch(()=>{if(live)setAccessViewer(null);});
    return()=>{live=false;};},[me,scopes,loaded,sources]);
  const noteSources=useMemo(()=>noteSourcesOf(sources),[sources]);
  const writableNoteSources=useMemo(()=>writableNoteSourcesOf(sources),[sources]);
  const hasNoteWriteScope=scopes===undefined||scopes===null||scopes.includes('root')||scopes.includes('knowledge-contents:write');
  const canComposeNote=loaded&&!error&&hasNoteWriteScope&&writableNoteSources.length>0;
  const documentUploadSources=useMemo(()=>uploadableDocumentSourcesOf(sources),[sources]);
  const hasDocumentWriteScope=scopes===undefined||scopes===null||scopes.includes('root')||scopes.includes('knowledge-documents:write');
  const canUploadDocument=loaded&&!error&&hasDocumentWriteScope&&documentUploadSources.length>0;
  const browseSources=useMemo(()=>browseSourcesOf(sources),[sources]);
  const graphSources=useMemo(()=>graphTabSourcesOf(sources),[sources]);
  const hasNotes=noteSources.length>0||browseSources.length>0;
  const hasGraph=graphSources.length>0;
  const [notesView,setNotesView]=useState<NotesView>(()=>address.get('view')==='explore'?'explore':'browse');
  const shownNotesView:NotesView=browseSources.length===0?'explore':noteSources.length===0?'browse':notesView;
  const [browseChoices,setBrowseChoices]=useState<BrowseChoices>(()=>browseChoicesFrom(address));
  const [graphSourceId,setGraphSourceId]=useState<string|undefined>(()=>address.get('source')||undefined);
  const [overviewSourceId,setOverviewSourceId]=useState<string|undefined>(()=>address.get('tab')==='overview'?(address.get('source')||undefined):undefined);
  // Until the sources are known the view asked for stands; then the one shown.
  const viewSearch=knowledgeViewSearch(tab,loaded?shownNotesView:notesView,browseChoices,submittedSearch,graphSourceId,overviewSourceId);
  const markHandleOpened=(handle:string)=>{
    if(boardSessionOpen.current||!isValidPrincipalId(principalId))return;
    const searchKey=knowledgeViewSearch('search','browse',{},submittedSearch);
    if(searchKey&&typeof window!=='undefined')updateKnowledgeSessionScrollY(principalId,searchKey,window.scrollY);
    markKnowledgeHandleOpened(principalId,handle);
    setOpenedTick(n=>n+1);
  };
  useEffect(()=>{if(reading?.handle)markHandleOpened(reading.handle);},[reading,principalId]);
  // Every note opened from here carries this view, so the reader's back arrow returns to it.
  const readState=useMemo(()=>originState(`/knowledge${viewSearch}`),[viewSearch]);
  const tabOptions=[...KNOWLEDGE_TAB_OPTIONS,...(accessViewer?[ACCESS_TAB_OPTION]:[]),...(hasNotes?[NOTES_TAB_OPTION]:[]),...(hasGraph?[GRAPH_TAB_OPTION]:[])];
  useEffect(()=>{if(tab==='access'&&!accessViewer)setTab('search');if(tab==='notes'&&loaded&&!hasNotes)setTab('search');if(tab==='graph'&&loaded&&!hasGraph)setTab('search');},[tab,accessViewer,loaded,hasNotes,hasGraph]);
  // The Access manager links to `?tab=access`: the tab opens once the core has said it is shown.
  const wantsAccess=useRef(typeof window!=='undefined'&&new URLSearchParams(window.location.search).get('tab')==='access');
  useEffect(()=>{if(accessViewer&&wantsAccess.current){wantsAccess.current=false;setTab('access');}},[accessViewer]);
  // A tab the reader chooses ends the wait for `?tab=access`: from then on the address follows the tab shown.
  const chooseTab=(next:KnowledgeTab)=>{wantsAccess.current=false;setTab(next);};
  // KV-8: the view is written back to the address in place (replace, never a new history entry), and only while
  // the address is this page's own (`…/knowledge`). While a `?tab=access` link still waits for the core's answer
  // on Search, the address is left as it came.
  useEffect(()=>{
    if(typeof window==='undefined'||!/\/knowledge\/?$/.test(window.location.pathname))return;
    if((wantsAccess.current&&tab==='search')||window.location.search===viewSearch)return;
    try{window.history.replaceState(window.history.state,'',`${window.location.pathname}${viewSearch}${window.location.hash}`);}catch{/* the address stays as it was */}
  },[viewSearch,tab]);
  const archiveKey=me?.id?KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX+me.id:null;
  const [includeArchive,setIncludeArchive]=useState(()=>Boolean(initialSearch.archive));
  // Card 40e0e542 (rider): a tick made before GET /principals/me resolves is the
  // caller's choice - kept, and stored once the key is known. The stored value
  // loads only while the box is still untouched.
  const archiveTouched=useRef(Boolean(initialSearch.archive));
  useEffect(()=>{if(!archiveKey)return;if(archiveTouched.current)writeIncludeArchive(archiveKey,includeArchive);else setIncludeArchive(readIncludeArchive(archiveKey));},[archiveKey,includeArchive]);
  const changeIncludeArchive=(value:boolean)=>{archiveTouched.current=true;setIncludeArchive(value);};
  // Search ratings (S9): the source hides older versions unless asked; this page asks only on this choice.
  const [includeSuperseded,setIncludeSuperseded]=useState(()=>Boolean(initialSearch.superseded));
  // E1191 S-KN-RESULTS: the body of the answer on screen, the per-source limit each group was asked at, and the
  // one "Show more" request in flight. A new search bumps the generation, so a late "more" answer is dropped.
  type SearchSnapshot={choices:SearchChoices;activeQ:string;activeKinds:string[];activeAllSources:boolean;activeSelected:string[];activeAllCategories:boolean;activeCategories:string[];activeArchive:boolean;activeSuperseded:boolean;body:Record<string,unknown>;searchCacheKey:string|null;};
  const lastSearchBody=useRef<Record<string,unknown>|null>(null);
  const lastSearchSnapshot=useRef<SearchSnapshot|null>(null);
  const searchGeneration=useRef(0);
  const [shownLimits,setShownLimits]=useState<Record<string,number>>({});
  // Per source: the "more" answer reported nothing cut (no truncatedResults, invalidResults or partial entry for it).
  const [moreComplete,setMoreComplete]=useState<Record<string,boolean>>({});
  const [moreBusy,setMoreBusy]=useState<string|null>(null);
  const [moreFailure,setMoreFailure]=useState<{sourceId:string;text:string}|null>(null);
  const [scopedRetryBusy,setScopedRetryBusy]=useState(false);
  const [scopedRetryError,setScopedRetryError]=useState('');
  const hasCodemapSource=useMemo(()=>sources.some(s=>(s.categories??[]).includes('relaybrain:codemap')),[sources]);
  const [includeCodemap,setIncludeCodemap]=useState(()=>Boolean(initialSearch.sources?.includes('codemap')));
  useEffect(()=>{let live=true;api('/knowledge-sources').then(v=>{if(live){setSources(Array.isArray(v.sources)?v.sources:[]);setLoaded(true);}}).catch(e=>{if(live){fail(e,'list');setLoaded(true);}});return()=>{live=false;};},[listAttempt]);
  const vocabulary=[...new Set(sources.filter(s=>allSources || selected.includes(s.id)).flatMap(s=>s.categories??[]))].sort();
  const toggle=(xs:string[],x:string)=>xs.includes(x)?xs.filter(v=>v!==x):[...xs,x];
  const executeSearchSnapshot=async(snap:SearchSnapshot)=>{
    boardRequest.current?.abort();boardRequest.current=null;boardSessionOpen.current=false;setLocalBoardSearch(null);setBoardWord('');
    searchRequest.current?.abort();scopedRetryRequest.current?.abort();scopedRetryRequest.current=null;
    moreRequest.current?.abort();moreRequest.current=null;
    const controller=new AbortController();
    searchRequest.current=controller;
    setScopedRetryBusy(false);setScopedRetryError('');
    setError('');setRetryable(null);setReading(null);setExplained(new Set());setRestoredAt(null);
    setSubmittedSearch(snap.choices);lastSearchSnapshot.current=snap;lastSearchBody.current=snap.body;
    const generation=++searchGeneration.current;
    setShownLimits({});setMoreComplete({});setMoreBusy(null);setMoreFailure(null);
    setBusy(true);setAnswer(null);setAskedQuery(snap.activeQ);
    try{
      const value:Answer=await api('/knowledge-queries',snap.body,controller.signal);
      if(controller.signal.aborted||generation!==searchGeneration.current)return;
      answerActor.current=searchActor;
      setAnswer(value);setSearchLog(log=>appendSearchRecord(log,{kind:'answer',answer:value}));
      if(isValidPrincipalId(principalId)&&snap.searchCacheKey)writeKnowledgeSessionCache(principalId,snap.searchCacheKey,{kind:'search',scrollY:typeof window!=='undefined'?window.scrollY:0,query:snap.activeQ,askedQuery:snap.activeQ,answer:value,selected:snap.activeSelected,allSources:snap.activeAllSources,kinds:snap.activeKinds,categories:snap.activeCategories,allCategories:snap.activeAllCategories,includeArchive:snap.activeArchive,includeSuperseded:snap.activeSuperseded});
    }catch(e){
      if(!controller.signal.aborted&&generation===searchGeneration.current){fail(e,'search');setSearchLog(log=>appendSearchRecord(log,{kind:'failed',failure:failureOf(e)}));}
    }finally{
      if(searchRequest.current===controller)searchRequest.current=null;
      if(generation===searchGeneration.current)setBusy(false);
    }
  };
  const runScopedRetry=async(targetIds:string[])=>{
    const snap=lastSearchSnapshot.current;
    if(!snap||!targetIds.length||busy||scopedRetryBusy)return;
    scopedRetryRequest.current?.abort();
    const controller=new AbortController();
    scopedRetryRequest.current=controller;
    const generation=searchGeneration.current;
    const scopedSources=[...targetIds,...(snap.choices.sources?.includes('codemap')?['codemap']:[])];
    setScopedRetryBusy(true);setScopedRetryError('');
    try{
      const value:Answer=await api('/knowledge-queries',{...snap.body,sources:scopedSources},controller.signal);
      if(controller.signal.aborted||generation!==searchGeneration.current)return;
      setSearchLog(log=>appendSearchRecord(log,{kind:'answer',answer:value}));
      setAnswer(current=>{
        const next=current?mergeScopedRetryAnswer(current,value,targetIds):value;
        if(isValidPrincipalId(principalId)&&snap.searchCacheKey)writeKnowledgeSessionCache(principalId,snap.searchCacheKey,{kind:'search',scrollY:typeof window!=='undefined'?window.scrollY:0,query:snap.activeQ,askedQuery:snap.activeQ,answer:next,selected:snap.activeSelected,allSources:snap.activeAllSources,kinds:snap.activeKinds,categories:snap.activeCategories,allCategories:snap.activeAllCategories,includeArchive:snap.activeArchive,includeSuperseded:snap.activeSuperseded});
        return next;
      });
    }catch(e){
      if(!controller.signal.aborted&&generation===searchGeneration.current){
        setSearchLog(log=>appendSearchRecord(log,{kind:'failed',failure:failureOf(e)}));
        setScopedRetryError(`Could not retry the incomplete sources; fast results are kept. ${failureMessage(failureOf(e))}`);
      }
    }finally{
      if(scopedRetryRequest.current===controller)scopedRetryRequest.current=null;
      if(generation===searchGeneration.current)setScopedRetryBusy(false);
    }
  };
  const runSearch=async(overrideChoices?:SearchChoices)=>{setError('');setRetryable(null);
    const activeQ=overrideChoices?.q??q;
    const activeKinds=overrideChoices?.kinds?[...overrideChoices.kinds]:kinds;
    const activeAllSources=overrideChoices?(!overrideChoices.sources):allSources;
    const activeSelected=overrideChoices?.sources?[...overrideChoices.sources]:selected;
    const activeAllCategories=overrideChoices?(!overrideChoices.categories):allCategories;
    const activeCategories=overrideChoices?.categories?[...overrideChoices.categories]:categories;
    const activeArchive=overrideChoices?.archive!==undefined?Boolean(overrideChoices.archive):includeArchive;
    const activeSuperseded=overrideChoices?.superseded!==undefined?Boolean(overrideChoices.superseded):includeSuperseded;
    if(!activeKinds.length || (!activeAllSources&&!activeSelected.length) || (!activeAllCategories&&!activeCategories.length)){setError('Choose at least one value in each narrowed selector.');return;}
    const activeCodemap=hasCodemapSource&&includeCodemap;
    const querySources=activeCodemap?[...(activeAllSources?sources.map(s=>s.id):activeSelected.filter(id=>id!=='codemap')),'codemap']:(!activeAllSources?activeSelected:undefined);
    const choices:SearchChoices={q:activeQ,...(querySources?{sources:querySources}:{}),...(activeKinds.join(',')!=='code,docs,data'?{kinds:activeKinds}:{}),...(!activeAllCategories?{categories:activeCategories}:{}),...(activeArchive?{archive:true}:{}),...(activeSuperseded?{superseded:true}:{})};
    const searchCacheKey=knowledgeViewSearch('search','browse',{},choices);
    const body=knowledgeSearchBody({q:activeQ,kinds:activeKinds,allSources:querySources?false:activeAllSources,selected:querySources??activeSelected,allCategories:activeAllCategories,categories:activeCategories,includeArchive:activeArchive,includeSuperseded:activeSuperseded});
    await executeSearchSnapshot({choices,activeQ,activeKinds,activeAllSources,activeSelected,activeAllCategories,activeCategories,activeArchive,activeSuperseded,body,searchCacheKey});
  };
  const initialRestoreHandled=useRef(!initialSearch.q);
  const pendingScrollYRef=useRef<number|null>(null);
  useEffect(()=>{
    if(initialRestoreHandled.current||!loaded||meLoading||tab!=='search'||!initialSearch.q)return;
    initialRestoreHandled.current=true;
    const searchCacheKey=knowledgeViewSearch('search','browse',{},initialSearch);
    if(isValidPrincipalId(principalId)&&searchCacheKey){
      const cached=readKnowledgeSessionCache(principalId,searchCacheKey);
      if(cached&&cached.kind==='search'){
        setQ(cached.query);setAskedQuery(cached.askedQuery);setSelected(cached.selected);setAllSources(cached.allSources);
        setKinds(cached.kinds);setCategories(cached.categories);setAllCategories(cached.allCategories);
        archiveTouched.current=true;setIncludeArchive(cached.includeArchive);setIncludeSuperseded(cached.includeSuperseded);
        pendingScrollYRef.current=cached.scrollY;
        const body=knowledgeSearchBody({
          q:cached.askedQuery,kinds:cached.kinds,allSources:cached.allSources&&!initialSearch.sources,
          selected:[...(initialSearch.sources??cached.selected)],allCategories:cached.allCategories,categories:cached.categories,
          includeArchive:cached.includeArchive,includeSuperseded:cached.includeSuperseded,
        });
        lastSearchBody.current=body;
        lastSearchSnapshot.current={
          choices:initialSearch,activeQ:cached.askedQuery,activeKinds:cached.kinds,activeAllSources:cached.allSources,
          activeSelected:cached.selected,activeAllCategories:cached.allCategories,activeCategories:cached.categories,
          activeArchive:cached.includeArchive,activeSuperseded:cached.includeSuperseded,body,searchCacheKey,
        };
        searchGeneration.current+=1;setShownLimits({});setMoreComplete({});setMoreFailure(null);
        setAnswer(cached.answer);setRestoredAt(cached.savedAt);
        return;
      }
    }
    void runSearch(initialSearch);
  },[loaded,meLoading,tab,initialSearch,principalId]);
  useEffect(()=>{
    if(pendingScrollYRef.current===null||!answer||restoredAt===null)return;
    const targetY=pendingScrollYRef.current;
    pendingScrollYRef.current=null;
    if(typeof window==='undefined'||targetY<=0||typeof window.scrollTo!=='function')return;
    window.scrollTo(0,targetY);
    if(typeof window.requestAnimationFrame==='function'){
      const rafId=window.requestAnimationFrame(()=>{if(Math.abs(window.scrollY-targetY)>2)window.scrollTo(0,targetY);});
      return()=>{if(typeof window.cancelAnimationFrame==='function')window.cancelAnimationFrame(rafId);};
    }
  },[answer,restoredAt]);
  const search=(e:React.FormEvent)=>{e.preventDefault();void runSearch();};
  const retry=()=>{if(retryable==='list'){setError('');setRetryable(null);setLoaded(false);setListAttempt(n=>n+1);}else if(retryable==='search')void(lastSearchSnapshot.current?executeSearchSnapshot(lastSearchSnapshot.current):runSearch());};
  const sourceName=(id:string)=>sources.find(s=>s.id===id)?.name??answer?.groups.find(g=>g.sourceId===id)?.sourceSlug??id;
  const explain=(hit:KnowledgeHit,sourceId:string,rank:number,groupSize:number)=>answer?explainHit({hit,rank,groupSize,sourceId,sourceLabel:sourceName(sourceId),coverage:answer.coverage,query:resultQuery,formatInstant:(value)=>formatDateTime(value,value)}):[];
  const toggleExplain=(key:string)=>setExplained(current=>{const next=new Set(current);if(next.has(key))next.delete(key);else next.add(key);return next;});
  // E1191 S-KN-RESULTS: ask ONE source again for up to 25 results and put its answer in place of its group. The
  // source's own order is kept and nothing is merged or re-ranked; if it does not answer, the first results stay.
  const showMore=async(sourceId:string)=>{
    const base=lastSearchBody.current;if(!base||moreBusy)return;
    moreRequest.current?.abort();
    const controller=new AbortController();
    moreRequest.current=controller;
    const generation=searchGeneration.current;
    setMoreBusy(sourceId);setMoreFailure(null);
    try{
      const value:Answer=await api('/knowledge-queries',{...base,sources:[sourceId],limitPerSource:KNOWLEDGE_LIMIT_PER_SOURCE_MAX},controller.signal);
      if(controller.signal.aborted||generation!==searchGeneration.current)return;
      setSearchLog(log=>appendSearchRecord(log,{kind:'answer',answer:value}));
      const group=value.groups.find(g=>g.sourceId===sourceId);
      if(!group||!value.coverage.answered.includes(sourceId)){setMoreFailure({sourceId,text:`${sourceName(sourceId)} did not answer the request for more results; the first results are kept.`});return;}
      setAnswer(current=>current?{...current,groups:current.groups.map(g=>g.sourceId===sourceId?group:g)}:current);
      setShownLimits(limits=>({...limits,[sourceId]:KNOWLEDGE_LIMIT_PER_SOURCE_MAX}));
      const moreCov=value.coverage;
      const complete=!moreCov.truncatedResults.includes(sourceId)&&!moreCov.invalidResults.includes(sourceId)&&!(moreCov.partialSources??[]).some(p=>p.id===sourceId);
      setMoreComplete(current=>({...current,[sourceId]:complete}));
    }catch(e){
      if(controller.signal.aborted||generation!==searchGeneration.current)return;
      setSearchLog(log=>appendSearchRecord(log,{kind:'failed',failure:failureOf(e)}));
      setMoreFailure({sourceId,text:`More results from ${sourceName(sourceId)} could not be loaded; the first results are kept. ${failureMessage(failureOf(e))}`});
    }finally{
      if(moreRequest.current===controller)moreRequest.current=null;
      if(generation===searchGeneration.current)setMoreBusy(null);
    }
  };
  const moreControl=(g:{sourceId:string;results:readonly unknown[]})=>{
    if(boardSearch)return null;
    const label=sourceName(g.sourceId),limit=shownLimits[g.sourceId]??KNOWLEDGE_LIMIT_PER_SOURCE,failure=moreFailure?.sourceId===g.sourceId?moreFailure.text:null;
    let body:React.ReactNode=null;
    if(limit>=KNOWLEDGE_LIMIT_PER_SOURCE_MAX)body=<p className="knowledge-more-note">{g.results.length>=KNOWLEDGE_LIMIT_PER_SOURCE_MAX?`Showing the first ${KNOWLEDGE_LIMIT_PER_SOURCE_MAX} results from ${label}, the most one search returns per source. Narrow the search to reach others.`:moreComplete[g.sourceId]?`All ${g.results.length} results from ${label} are shown.`:`Showing ${g.results.length} ${g.results.length===1?'result':'results'} from ${label}.`}</p>;
    else if(g.results.length>=limit)body=<Button variant="secondary" size="compact" disabled={moreBusy!==null} onClick={()=>void showMore(g.sourceId)}>{moreBusy===g.sourceId?'Loading…':`Show more from ${label}`}</Button>;
    if(!body&&!failure)return null;
    return <div className="knowledge-more" key={`more-${g.sourceId}`}>{body}{failure&&<p className="knowledge-more-failure" role="alert">{failure}</p>}</div>;
  };
  // The chips read the same state the checkboxes inside them edit.
  const sourcesSummary=allSources?'all':selected.length===1?sourceName(selected[0]):`${selected.length} of ${sources.length}`;
  const categoriesSummary=allCategories?'all':categories.length<=2&&categories.length>0?categories.join(', '):`${categories.length} selected`;
  const cov=answer?.coverage;
  const retryableIds=cov?retryableIncompleteSourceIds(cov):[];
  const retryIncompleteSearch=retryableIds.length>0;
  const hasScopedRetry=retryableIds.length>0&&Boolean(cov?.consulted.some(id=>!retryableIds.includes(id)));
  const incompleteSources=new Set([
    ...(cov?.partialSources??[]).map(entry=>entry.id),
    ...(cov?.timedOut??[]),
    ...(cov?.unavailable??[]).map(entry=>entry.id),
    ...(cov?.refusedBySource??[]),
    ...(cov?.refusedByPolicy??[]),
    ...(cov?.invalidResults??[]),
    ...(cov?.truncatedResults??[]),
  ]);
  const emptySourceText=(id:string)=>incompleteSources.has(id)
    ? 'No results returned from this incomplete source.'
    : 'No matching authorized results.';
  const outcome=cov?answerOutcome(cov):null;
  const states=cov?sourceStates(cov,sourceName):[];
  const canOfferBoardSearch=searchActor!==null && answerActor.current===searchActor && restoredAt===null
    && originalAnswer!==null && answerOutcome(originalAnswer.coverage)==='partial'
    && originalAnswer.groups.every(group=>group.results.length===0);
  const recoveryCoverage=canOfferBoardSearch?originalAnswer.coverage:null;
  const recoveryBoard=recoveryCoverage&&sources.find(source=>
    source.inProcess===true && recoveryCoverage.consulted.includes(source.id) && recoveryCoverage.answered.includes(source.id)
    && originalAnswer?.groups.some(group=>group.sourceId===source.id)
    && !recoveryCoverage.partialSources?.some(entry=>entry.id===source.id)
    && !recoveryCoverage.invalidResults.includes(source.id) && !recoveryCoverage.truncatedResults.includes(source.id)
  );
  const recoveryWords=recoveryBoard?boardRecoveryWords(askedQuery):[];
  const runBoardSearch=async(word:string)=>{
    const original=lastSearchBody.current;
    if(!original||!recoveryBoard||searchActor===null||!recoveryWords.includes(word)||boardRequest.current)return;
    const scope={actor:searchActor,sourceId:recoveryBoard.id,word};
    const controller=new AbortController();
    boardRequest.current=controller;boardSessionOpen.current=true;
    setLocalBoardSearch({...scope,status:'searching'});setReading(null);setExplained(new Set());
    try{
      const result:Answer=await api('/knowledge-queries',{...original,q:word,sources:[scope.sourceId]},controller.signal);
      if(controller.signal.aborted)return;
      // A scoped search can only display answers from the Board selected by the user.
      if(result.groups.some(group=>group.sourceId!==scope.sourceId)
        || result.coverage.consulted.some(sourceId=>sourceId!==scope.sourceId)){
        setLocalBoardSearch({...scope,status:'failed'});
      }else{
        setLocalBoardSearch({...scope,status:'ready',answer:result});
      }
    }catch{
      if(!controller.signal.aborted)setLocalBoardSearch({...scope,status:'failed'});
    }finally{
      if(boardRequest.current===controller)boardRequest.current=null;
    }
  };
  const restoreOriginalSearch=()=>{
    boardRequest.current?.abort();boardRequest.current=null;boardSessionOpen.current=false;returnToWordChoice.current=true;
    setLocalBoardSearch(null);setReading(null);setExplained(new Set());
    const original=lastSearchSnapshot.current;
    if(original){
      setQ(original.activeQ);setKinds(original.activeKinds);setAllSources(original.activeAllSources);
      setSelected(original.activeSelected);setAllCategories(original.activeAllCategories);setCategories(original.activeCategories);
      setIncludeArchive(original.activeArchive);setIncludeSuperseded(original.activeSuperseded);
      setIncludeCodemap(original.choices.sources?.includes('codemap')??false);
    }
  };
  const total=answer?answer.groups.reduce((n,g)=>n+g.results.length,0):0;
  const countText=answer?resultsCountText(answer.groups):null;
  const noCloseMatch=answer?answerNoCloseMatch(answer.groups):false;
  const mainClassName=['knowledge-page',(tab==='graph'||tab==='overview')?'knowledge-page--wide':'',(tab==='graph'&&workspaceMaximized)?'knowledge-page--maximized':''].filter(Boolean).join(' ');
  const PageRoot=useInsideMainLandmark()?'div':'main';
  return <PageRoot className={mainClassName}>
    <PageHeader
      eyebrow={<span className="knowledge-eyebrow">Your authorized sources</span>}
      title="Knowledge"
      subtitle="Search the knowledge sources you may read; the core checks your access on every request."
      className="knowledge-header-row"
      actionsClassName="knowledge-header-actions"
      secondaryActions={[
        ...(canUploadDocument ? [{ id: 'upload-file', label: 'Upload file', onClick: () => setUploadOpen(true) }] : []),
        ...(canComposeNote ? [{ id: 'new-note', label: 'New note', onClick: () => setNoteEditorOpen(true) }] : []),
      ]}
    />
    <SegmentedControl<KnowledgeTab> ariaLabel="Knowledge view" className="knowledge-tabs" options={tabOptions} value={tab} onChange={chooseTab} tabs={KNOWLEDGE_TAB_IDS}/>
    <div role="tabpanel" id={knowledgePanelId(tab)} aria-labelledby={knowledgeTabId(tab)} tabIndex={0} className="knowledge-panel">
    {tab==='overview'&&<KnowledgeOverviewTab sources={sources} sourcesLoaded={loaded} initialSourceId={overviewSourceId} onSourceChange={setOverviewSourceId} onOpenBrowseNotes={(sourceId,show)=>{setBrowseChoices({sourceId,show:show??'all',order:'title'});setNotesView('browse');setTab('notes');}}/>}
    {tab==='sources'&&<KnowledgeSources/>}
    {tab==='repositories'&&<KnowledgeRepositoriesTab initialRepositoryId={routeRepositoryId??null}/>}
    {tab==='access'&&accessViewer&&<KnowledgeAccess viewer={accessViewer} sources={sources}/>}
    {tab==='notes'&&hasNotes&&<>
      {browseSources.length>0&&noteSources.length>0&&<SegmentedControl<NotesView> ariaLabel="Notes view" className="knowledge-view-switch" options={NOTES_VIEW_OPTIONS} value={shownNotesView} onChange={setNotesView}/>}
      {shownNotesView==='browse'&&<KnowledgeBrowse sources={browseSources} initial={browseChoices} onFiltersChange={setBrowseChoices} linkState={readState} principalId={principalId} openedHandles={openedHandles} onOpenHandle={markHandleOpened}/>}
      {shownNotesView==='explore'&&<KnowledgeNotes sources={noteSources} onOpenReader={setReading} sourceLabel={sourceName}/>}
    </>}
    {tab==='graph'&&hasGraph&&<KnowledgeVaultGraphTab sources={graphSources} initialSourceId={graphSourceId} onSourceChange={setGraphSourceId} linkState={readState} workspaceMaximized={workspaceMaximized} onToggleWorkspaceMaximized={()=>setWorkspaceMaximized((v)=>!v)}/>}
    {tab==='search'&&<>
    {error&&<div role="alert" className="knowledge-error"><p>{error}</p>{retryable&&<Button variant="secondary" size="compact" onClick={retry}>Retry</Button>}</div>}
    {loaded&&!sources.length&&!error?<section className="knowledge-card"><h2>No knowledge sources available</h2><p>An owner can configure a knowledge endpoint on an existing Service and grant you read access.</p><RequestChangeButton target={{kind:'knowledge',sources:[]}} intro="Ask for read access to a knowledge Service:"/></section>:<>
    <form onSubmit={search} className="knowledge-card" aria-label="Knowledge search">
      <div className="knowledge-search-row">
        <div className="knowledge-query">
          <Search size={16} className="knowledge-query-icon" aria-hidden="true"/>
          <input aria-label="Search knowledge" value={q} onChange={e=>setQ(e.target.value)} maxLength={1024} required placeholder="Find a note, report or decision…" />
        </div>
        <Button type="submit" disabled={busy||!loaded}>{busy?'Working…':'Search'}</Button>
      </div>
      <div className="knowledge-chips" role="group" aria-label="Search filters">
        <span className="knowledge-chips-label" aria-hidden="true">Filters:</span>
        <ChipPopover name="Sources" summary={sourcesSummary} footer={loaded?<RequestChangeButton target={{kind:'knowledge',sources:sources.map(s=>({id:s.id,name:s.name}))}} intro="Missing a Project's notes?"/>:undefined}>
          <label className="knowledge-chip-option"><input type="checkbox" checked={allSources} onChange={e=>setAllSources(e.target.checked)}/>All authorized</label>{!allSources&&sources.map(s=><div className="knowledge-source-option" key={s.id}><label className="knowledge-chip-option"><input type="checkbox" checked={selected.includes(s.id)} onChange={()=>setSelected(toggle(selected,s.id))} aria-describedby={`knowledge-source-${s.id}`}/>{s.name}</label><span className="knowledge-source-note" id={`knowledge-source-${s.id}`}>{sourceCompartmentsText(s)}</span></div>)}
        </ChipPopover>
        <ChipPopover name="Kinds" summary={kinds.length?kinds.join(', '):'none'}>
          {['code','docs','data'].map(k=><label className="knowledge-chip-option" key={k}><input type="checkbox" checked={kinds.includes(k)} onChange={()=>setKinds(toggle(kinds,k))}/>{k}</label>)}
        </ChipPopover>
        <ChipPopover name="Categories" summary={categoriesSummary}>
          <label className="knowledge-chip-option"><input type="checkbox" checked={allCategories} onChange={e=>setAllCategories(e.target.checked)}/>All authorized</label>{!allCategories&&vocabulary.map(c=><label className="knowledge-chip-option" key={c}><input type="checkbox" checked={categories.includes(c)} onChange={()=>setCategories(toggle(categories,c))}/>{c}</label>)}
        </ChipPopover>
        <ToggleChip pressed={includeArchive} onPressedChange={changeIncludeArchive}>Include archive</ToggleChip>
        <ToggleChip pressed={includeSuperseded} onPressedChange={setIncludeSuperseded}>Show older versions</ToggleChip>
        {hasCodemapSource&&<ToggleChip pressed={includeCodemap} onPressedChange={setIncludeCodemap}>Include CodeMap</ToggleChip>}
      </div>
      <p className="knowledge-disclosure"><span>{boardSearch?'Original search sources:':'Searching'} {sources.filter(s=>allSources||selected.includes(s.id)).map(s=>s.name).join(', ')||'none'}</span><InfoTip label="Where this query goes">This query will be sent to eligible sources in this selection. Identity-filtered sources receive your source-specific identity and permitted groups.</InfoTip></p>
    </form>
    {boardSearch&&<section className="knowledge-card" aria-labelledby="knowledge-board-search">
      <h2 id="knowledge-board-search" ref={boardHeading} tabIndex={-1}>RelayHall Board only</h2>
      <p>The original filters apply to <strong>{boardSearch.word}</strong>.</p>
      {boardSearch.status==='searching'&&<p role="status">Searching the Board…</p>}
      {boardSearch.status==='failed'&&<p role="alert">The Board search could not finish.</p>}
      {boardSearch.status==='failed'&&<Button variant="secondary" size="compact" onClick={()=>void runBoardSearch(boardSearch.word)}>Retry Board search</Button>}
      <Button variant="secondary" size="compact" onClick={restoreOriginalSearch}>Return to original search</Button>
    </section>}
    {!boardSearch&&recoveryWords.length>0&&<section className="knowledge-card" aria-labelledby="knowledge-board-recovery">
      <h2 id="knowledge-board-recovery">Try one word on the RelayHall Board</h2>
      <p>The Board matches literal text. Choose one word to search the Board only with your original filters.</p>
      <label htmlFor="knowledge-board-word">Word from your search</label>{' '}
      <select id="knowledge-board-word" ref={boardWordSelect} value={boardWord} onChange={event=>setBoardWord(event.target.value)}>
        <option value="">Choose a word</option>
        {recoveryWords.map(word=><option key={word} value={word}>{word}</option>)}
      </select>{' '}
      <Button variant="secondary" size="compact" disabled={!boardWord||busy} onClick={()=>void runBoardSearch(boardWord)}>Search RelayHall Board only</Button>
    </section>}
    {cov&&outcome&&<section className="knowledge-card" aria-label="Search coverage"><h2>Search coverage</h2>
      <p className={`knowledge-outcome knowledge-outcome--${outcome}`}>{OUTCOME_TEXT[outcome]}</p>
      <p>{cov.answered.length} of {cov.consulted.length} consulted sources answered.</p>
      <p>{scopeLine(cov)}</p>
      {states.length>0&&<ul className="knowledge-source-states">{states.map(s=><li key={s.kind+s.id}>{s.text}</li>)}</ul>}
      {cov.truncatedResults.length>0&&<p>Some result lists were truncated. Narrow the search for more precise results.</p>}
      {cov.invalidResults.length>0&&<p>Invalid source results were omitted.</p>}
      {hasScopedRetry&&!boardSearch&&<Button variant="secondary" size="compact" disabled={busy||scopedRetryBusy} onClick={()=>{
        void runScopedRetry(retryableIds);
      }}>{scopedRetryBusy?'Retrying incomplete…':'Retry incomplete sources'}</Button>}
      {retryIncompleteSearch&&!boardSearch&&<Button variant="secondary" size="compact" disabled={busy||scopedRetryBusy} onClick={()=>{
        if(lastSearchSnapshot.current)void executeSearchSnapshot(lastSearchSnapshot.current);
      }}>Retry search</Button>}
      {scopedRetryError&&!boardSearch&&<p className="knowledge-more-failure" role="alert">{scopedRetryError}</p>}
      <small>Audit reference: {answer?.auditRef}</small>
    </section>}
    {restoredAt!==null&&answer&&cov&&<div className="knowledge-restored-banner" role="status"><span>{`Restored from ${formatRestoredTime(restoredAt)} — Re-run search to refresh`}</span><Button variant="secondary" size="compact" onClick={()=>{const searchCacheKey=knowledgeViewSearch('search','browse',{},submittedSearch);if(isValidPrincipalId(principalId)&&searchCacheKey)clearKnowledgeSessionCacheEntry(principalId,searchCacheKey);void runSearch();}}>Refresh</Button></div>}
    {answer&&cov&&(()=>{
      const visibleGroups = answer.groups;
      const renderResultCard = (h: KnowledgeHit, sourceId: string, label: string, gi: number, i: number, groupSize: number, canGraph: boolean) => {
        const hitTitle=cleanKnowledgeTitle(h.title);
        const hitSnippet=cleanKnowledgeSnippet(h.snippet);
        const cleanedHit={...h,title:hitTitle,snippet:hitSnippet};
        const key=`${gi}-${i}`,open=explained.has(key),rows=explain(cleanedHit,sourceId,i+1,groupSize),rating=ratingView(h),mv=matchView(cleanedHit,resultQuery);
        return <li className="knowledge-result" key={`${sourceId}:${h.handle}:${i}`}>
          <div className="knowledge-tags">{h.contentKind}{h.category?' · '+h.category:''} · {compartmentText(h.compartment)}</div>
          <div className="knowledge-rating" role="group" aria-label={`Rating of result ${i+1}`}>
            <span className="knowledge-source-pill">{label}</span>
            <span className="knowledge-rank">Rank {i+1}</span>
            <span className="knowledge-match-summary">{mv.summary}</span>
            {rating.barPercent!==null&&<span className="knowledge-rating-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={rating.barPercent} aria-label={`${rating.barLabel==='rank agreement'?'Rank agreement':'Score'} ${rating.barPercent}% of the best possible`}><span className="knowledge-rating-fill" style={{width:`${rating.barPercent}%`}}/></span>}
            {rating.barPercent!==null&&<span className="knowledge-rating-value">{rating.barPercent}%{rating.barLabel==='rank agreement'?' rank agreement':''}</span>}
            {rating.chips.map(chip=><span className="knowledge-rating-chip" key={chip}>{chip}</span>)}
            {mv.rules.map((rule,ri)=><span className="knowledge-rating-chip" key={`${ri}-${rule}`}>{rule}</span>)}
            {rating.authority&&<span className="knowledge-rating-chip knowledge-rating-authority">{rating.authority}</span>}
            {rating.superseded==='word'&&<span className="knowledge-rating-chip knowledge-rating-superseded">Superseded</span>}
            {rating.superseded==='link'&&<Button variant="secondary" size="compact" className="knowledge-rating-newer" ariaLabel={`Superseded: open the newer version of ${hitTitle}`} onClick={()=>setReading({handle:h.superseded!.by!,title:`Newer version of ${hitTitle}`,sourceLabel:label,facts:[]})}>Superseded · open newer</Button>}
            {openedHandles.has(h.handle)&&<span className="knowledge-opened-badge">Opened</span>}
          </div>
          <h3 className="knowledge-result-title"><button type="button" className="knowledge-title" aria-haspopup="dialog" onClick={()=>setReading({handle:h.handle,title:hitTitle,sourceLabel:label,sourceId,facts:rows,...(h.original?{originalHandle:h.original,derivedSnippet:hitSnippet}:{})})}>{hitTitle}</button></h3>
          {hitSnippet&&<blockquote className="knowledge-snippet">{hitSnippet}</blockquote>}
          <div className="knowledge-result-meta"><span>Source: {label}</span>
            <Button variant="secondary" size="compact" ariaExpanded={open} ariaControls={`knowledge-explain-${key}`} ariaLabel={`Why this matched: ${hitTitle}`} onClick={()=>toggleExplain(key)}>Why this matched</Button>
            {h.original&&<Button variant="secondary" size="compact" ariaLabel={`Preview original attachment: ${hitTitle}`} onClick={()=>setReading({handle:h.handle,title:hitTitle,sourceLabel:label,sourceId,facts:rows,originalHandle:h.original,derivedSnippet:hitSnippet,autoLoadAttachment:true})}>Preview original attachment</Button>}
            {canGraph&&<OpenInGraphLink sourceId={sourceId} handle={h.handle} state={readState} className="knowledge-result-graph-link" ariaLabel={`Open in graph: ${hitTitle}`} onClick={()=>markHandleOpened(h.handle)}/>}</div>
          <dl className="knowledge-explain" id={`knowledge-explain-${key}`} hidden={!open}>{rows.map(row=><React.Fragment key={row.term}><dt>{row.term}</dt><dd>{row.detail}</dd></React.Fragment>)}</dl>
        </li>;
      };
      const combinedItems = resultsView === 'combined' ? interleaveKnowledgeGroups(visibleGroups) : [];
      const groupSummaries = resultsView === 'combined' ? visibleGroups.map((g, gi) => {
        const label = sourceName(g.sourceId);
        const gm = groupMatchView(g);
        const hasReading = Boolean(gm.readAs || gm.rules.length || gm.rerankerNote || gm.hint);
        return { g, gi, label, gm, hasReading };
      }).filter((item) => item.hasReading || item.gm.noStrongMatch || !item.g.results.length) : [];
      return <section className="knowledge-results" aria-label="Results">
        {visibleGroups.length>0&&<div className="knowledge-results-header">
          {countText&&<p className="knowledge-results-count">{countText}</p>}
          <SegmentedControl<ResultsView> ariaLabel="Results view" className="knowledge-results-switch" options={RESULTS_VIEW_OPTIONS} value={resultsView} onChange={setResultsView}/>
        </div>}
        {total===0&&<p className="knowledge-empty" role="status">{boardSearch&&outcome==='complete'
          ? 'No matching results on the RelayHall Board with these filters.' : emptyAnswerText(cov)}</p>}
        {noCloseMatch&&<p className="knowledge-no-close-match" role="status">{NO_CLOSE_MATCH_TEXT}</p>}
        {resultsView==='combined'?<>
          {groupSummaries.length>0&&<div className="knowledge-combined-summaries">{groupSummaries.map(({ g, label, gm, hasReading })=>(
            <div className="knowledge-combined-group-note" key={g.sourceId}>
              <span className="knowledge-source-pill">{label}</span>
              {hasReading&&<div className="knowledge-reading">{gm.readAs&&<span className="knowledge-reading-kinds">{gm.readAs}</span>}{gm.rules.map((rule,ri)=><span className="knowledge-rating-chip" key={`${ri}-${rule}`}>{rule}</span>)}{gm.rerankerNote&&<span className="knowledge-reading-reranker">{gm.rerankerNote}</span>}{gm.hint&&<p className="knowledge-reading-hint">{gm.hint}</p>}</div>}
              {gm.noStrongMatch&&<span className="knowledge-no-strong-match" role="status">No strong match</span>}
              {!g.results.length&&<span className="knowledge-combined-empty">{emptySourceText(g.sourceId)}</span>}
            </div>
          ))}</div>}
          {combinedItems.length>0&&<ol className="knowledge-result-list">{combinedItems.map(({ group, groupIndex, hit, rankIndex })=>{
            const label=sourceName(group.sourceId);
            const groupSource=sources.find(s=>s.id===group.sourceId);
            const canGraph=sourceDeclaresGraph(groupSource);
            return renderResultCard(hit, group.sourceId, label, groupIndex, rankIndex, group.results.length, canGraph);
          })}</ol>}
          {combinedItems.length>0&&visibleGroups.map(g=>moreControl(g))}
        </>:visibleGroups.map((g,gi)=>{const label=sourceName(g.sourceId),groupSource=sources.find(s=>s.id===g.sourceId),canGraph=sourceDeclaresGraph(groupSource),gm=groupMatchView(g),hasReading=Boolean(gm.readAs||gm.rules.length||gm.rerankerNote||gm.hint);return <section className="knowledge-group" key={g.sourceId} aria-labelledby={`knowledge-group-${gi}`}><h2 id={`knowledge-group-${gi}`}>{label}</h2>{hasReading&&<div className="knowledge-reading">{gm.readAs&&<span className="knowledge-reading-kinds">{gm.readAs}</span>}{gm.rules.map((rule,ri)=><span className="knowledge-rating-chip" key={`${ri}-${rule}`}>{rule}</span>)}{gm.rerankerNote&&<span className="knowledge-reading-reranker">{gm.rerankerNote}</span>}{gm.hint&&<p className="knowledge-reading-hint">{gm.hint}</p>}</div>}{!g.results.length?<p>{emptySourceText(g.sourceId)}</p>:<>
          {gm.noStrongMatch&&<p className="knowledge-no-strong-match" role="status">No strong match</p>}
          <ol className="knowledge-result-list">{g.results.map((h,i)=>renderResultCard(h,g.sourceId,label,gi,i,g.results.length,canGraph))}</ol>{moreControl(g)}</>}</section>;})}
      </section>;
    })()}
    {loaded&&sources.length>0&&<div className="knowledge-status-disclosure">
      <Button variant="secondary" size="compact" icon={statusOpen?<ChevronUp size={16}/>:<ChevronDown size={16}/>} ariaExpanded={statusOpen} ariaControls="knowledge-status-region" onClick={()=>setStatusOpen(open=>!open)}>Source status</Button>
      <div id="knowledge-status-region" hidden={!statusOpen}><KnowledgeStatus sources={sources} log={searchLog} label={sourceName}/></div>
    </div>}
    </>}
    </>}
    {reading&&<KnowledgeReader item={reading} onClose={()=>setReading(null)} fullPageState={readState}/>}
    {noteEditorOpen&&<KnowledgeNoteEditor sources={sources} onClose={()=>setNoteEditorOpen(false)} onOpenCommitted={(item)=>setReading(item)}/>}
    {uploadOpen&&<KnowledgeDocumentUpload sources={sources} onClose={()=>setUploadOpen(false)} onOpenCommitted={(item)=>setReading(item)}/>}
    </div>
  </PageRoot>;
}
