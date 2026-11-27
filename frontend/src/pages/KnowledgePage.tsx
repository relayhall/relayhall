import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { authenticatedFetch } from '../utils/auth';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { formatDateTime } from '../utils/dateFormat';
import { ChevronDown, ChevronUp, Search } from 'lucide-react';
import { Button } from '../components/Button';
import { ChipPopover, InfoTip, ToggleChip } from '../components/ui/ChipPopover';
import { SegmentedControl, type SegmentedOption } from '../components/ui/SegmentedControl';
import { RequestChangeButton } from '../components/approvals/RequestChangeDialog';
import { KnowledgeReader, type KnowledgeReaderItem } from '../components/knowledge/KnowledgeReader';
import { KnowledgeStatus } from '../components/knowledge/KnowledgeStatus';
import { KnowledgeSources } from '../components/knowledge/KnowledgeSources';
import { KnowledgeAccess } from '../components/knowledge/KnowledgeAccess';
import { KnowledgeNotes } from '../components/knowledge/KnowledgeNotes';
import { KnowledgeBrowse, type BrowseFilters } from '../components/knowledge/KnowledgeBrowse';
import { originState } from '../components/knowledge/knowledgeRead';
import { OpenInGraphLink } from '../components/knowledge/OpenInGraphLink';
import { KnowledgeVaultGraphTab } from '../components/knowledge/KnowledgeVaultGraphTab';
import { KnowledgeOverviewTab } from '../components/knowledge/KnowledgeOverviewTab';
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
  OUTCOME_TEXT, answerOutcome, classifyKnowledgeFailure, compartmentText, emptyAnswerText, explainHit, failureMessage,
  groupMatchView, matchView, ratingView, sourceCompartmentsText, sourceStates, unreachableFailure,
  type KnowledgeAnswer, type KnowledgeFailure, type KnowledgeHit, type KnowledgeSource,
} from '../components/knowledge/knowledgeModel';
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
type KnowledgeTab = 'overview' | 'search' | 'sources' | 'access' | 'notes' | 'graph';
const KNOWLEDGE_TAB_OPTIONS: Array<SegmentedOption<KnowledgeTab>> = [
  { value: 'overview', label: 'Overview' },
  { value: 'search', label: 'Search' },
  { value: 'sources', label: 'Sources' },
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
const tabFromAddress = (value: string | null): KnowledgeTab => (value === 'overview' || value === 'sources' || value === 'notes' || value === 'graph' ? value : 'search');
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
  if (tab === 'overview' && overviewSourceId) params.set('source', overviewSourceId);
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
async function api(path:string, body?:unknown) {
  let response:Response;
  try { response = await authenticatedFetch(API+path, body ? { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body) } : {}); } catch { throw new KnowledgeRequestError(unreachableFailure()); }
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
  const routerLocation=useContext(UNSAFE_LocationContext);
  const [address]=useState(()=>new URLSearchParams(routerLocation?.location.search||(typeof window!=='undefined'?window.location.search:'')));
  const initialSearch=useMemo(()=>searchChoicesFrom(address),[address]);
  const [sources,setSources]=useState<KnowledgeSource[]>([]),[loaded,setLoaded]=useState(false),[q,setQ]=useState(()=>initialSearch.q??'');
  const [selected,setSelected]=useState<string[]>(()=>initialSearch.sources?[...initialSearch.sources]:[]),[kinds,setKinds]=useState(()=>initialSearch.kinds?[...initialSearch.kinds]:['code','docs','data']),[categories,setCategories]=useState<string[]>(()=>initialSearch.categories?[...initialSearch.categories]:[]);
  const [allSources,setAllSources]=useState(()=>!initialSearch.sources),[allCategories,setAllCategories]=useState(()=>!initialSearch.categories);
  const [submittedSearch,setSubmittedSearch]=useState<SearchChoices>(()=>initialSearch);
  const [restoredAt,setRestoredAt]=useState<number|null>(null);
  const [openedTick,setOpenedTick]=useState(0);
  const [answer,setAnswer]=useState<Answer|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [retryable,setRetryable]=useState<null|'list'|'search'>(null),[listAttempt,setListAttempt]=useState(0);
  const fail=(caught:unknown,which:'list'|'search')=>{const failure=failureOf(caught);setError(failureMessage(failure));setRetryable(failure.retry?which:null);};
  const [askedQuery,setAskedQuery]=useState(()=>initialSearch.q??'');
  const [explained,setExplained]=useState<Set<string>>(()=>new Set());
  const [reading,setReading]=useState<KnowledgeReaderItem|null>(null);
  // Line 2 (the status panel): every search run on this page, its answer or its
  // failure, in memory only. A reload starts it again; nothing is stored.
  const [searchLog,setSearchLog]=useState<KnowledgeSearchRecord[]>([]);
  const [tab,setTab]=useState<KnowledgeTab>(()=>tabFromAddress(address.get('tab')));
  const [workspaceMaximized,setWorkspaceMaximized]=useState(false);
  useEffect(()=>{if(tab!=='graph')setWorkspaceMaximized(false);},[tab]);
  // Source status is collapsed until the reader opens it. It stays mounted, hidden, so its own state (the recorded figures) survives a collapse.
  const [statusOpen,setStatusOpen]=useState(false);
  const { me, scopes, loading: meLoading }=useMyPrincipal();
  const principalId=me?.id??null;
  const openedHandles=useMemo(()=>(isValidPrincipalId(principalId)?readOpenedKnowledgeHandles(principalId):new Set<string>()),[principalId,openedTick]);
  // F14-3b (section 3.2, C4): the Access tab is shown to an administrator, and to
  // a Project owner once the core has said so; nobody else is asked anything.
  const [accessViewer,setAccessViewer]=useState<'administrator'|'owner'|null>(null);
  useEffect(()=>{let live=true;if(!me||!loaded){setAccessViewer(null);return;}
    void accessTabViewer({role:me.role,scopes,sources}).then(v=>{if(live)setAccessViewer(v);}).catch(()=>{if(live)setAccessViewer(null);});
    return()=>{live=false;};},[me,scopes,loaded,sources]);
  const noteSources=useMemo(()=>noteSourcesOf(sources),[sources]);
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
    if(!isValidPrincipalId(principalId))return;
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
  useEffect(()=>{let live=true;api('/knowledge-sources').then(v=>{if(live){setSources(Array.isArray(v.sources)?v.sources:[]);setLoaded(true);}}).catch(e=>{if(live){fail(e,'list');setLoaded(true);}});return()=>{live=false;};},[listAttempt]);
  const vocabulary=[...new Set(sources.filter(s=>allSources || selected.includes(s.id)).flatMap(s=>s.categories??[]))].sort();
  const toggle=(xs:string[],x:string)=>xs.includes(x)?xs.filter(v=>v!==x):[...xs,x];
  const runSearch=async(overrideChoices?:SearchChoices)=>{setError('');setRetryable(null);setReading(null);setExplained(new Set());setRestoredAt(null);
    const activeQ=overrideChoices?.q??q;
    const activeKinds=overrideChoices?.kinds?[...overrideChoices.kinds]:kinds;
    const activeAllSources=overrideChoices?(!overrideChoices.sources):allSources;
    const activeSelected=overrideChoices?.sources?[...overrideChoices.sources]:selected;
    const activeAllCategories=overrideChoices?(!overrideChoices.categories):allCategories;
    const activeCategories=overrideChoices?.categories?[...overrideChoices.categories]:categories;
    const activeArchive=overrideChoices?.archive!==undefined?Boolean(overrideChoices.archive):includeArchive;
    const activeSuperseded=overrideChoices?.superseded!==undefined?Boolean(overrideChoices.superseded):includeSuperseded;
    if(!activeKinds.length || (!activeAllSources&&!activeSelected.length) || (!activeAllCategories&&!activeCategories.length)){setError('Choose at least one value in each narrowed selector.');return;}
    const nextChoices:SearchChoices={q:activeQ,...(!activeAllSources?{sources:activeSelected}:{}),...(activeKinds.join(',')!=='code,docs,data'?{kinds:activeKinds}:{}),...(!activeAllCategories?{categories:activeCategories}:{}),...(activeArchive?{archive:true}:{}),...(activeSuperseded?{superseded:true}:{})};
    setSubmittedSearch(nextChoices);
    const searchCacheKey=knowledgeViewSearch('search','browse',{},nextChoices);
    setBusy(true);setAnswer(null);setAskedQuery(activeQ);try{const value:Answer=await api('/knowledge-queries',{protocol_version:2,q:activeQ,kinds:activeKinds,...(!activeAllSources?{sources:activeSelected}:{}),...(!activeAllCategories?{categories:activeCategories}:{}),includeArchive:activeArchive,...(activeSuperseded?{includeSuperseded:true}:{}),limitPerSource:8,timeoutMs:8000});setAnswer(value);setSearchLog(log=>appendSearchRecord(log,{kind:'answer',answer:value}));if(isValidPrincipalId(principalId)&&searchCacheKey)writeKnowledgeSessionCache(principalId,searchCacheKey,{kind:'search',scrollY:typeof window!=='undefined'?window.scrollY:0,query:activeQ,askedQuery:activeQ,answer:value,selected:activeSelected,allSources:activeAllSources,kinds:activeKinds,categories:activeCategories,allCategories:activeAllCategories,includeArchive:activeArchive,includeSuperseded:activeSuperseded});}catch(e){fail(e,'search');setSearchLog(log=>appendSearchRecord(log,{kind:'failed',failure:failureOf(e)}));}finally{setBusy(false);}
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
  const retry=()=>{if(retryable==='list'){setError('');setRetryable(null);setLoaded(false);setListAttempt(n=>n+1);}else if(retryable==='search')void runSearch();};
  const sourceName=(id:string)=>sources.find(s=>s.id===id)?.name??answer?.groups.find(g=>g.sourceId===id)?.sourceSlug??id;
  const explain=(hit:KnowledgeHit,sourceId:string,rank:number,groupSize:number)=>answer?explainHit({hit,rank,groupSize,sourceId,sourceLabel:sourceName(sourceId),coverage:answer.coverage,query:askedQuery,formatInstant:(value)=>formatDateTime(value,value)}):[];
  const toggleExplain=(key:string)=>setExplained(current=>{const next=new Set(current);if(next.has(key))next.delete(key);else next.add(key);return next;});
  // The chips read the same state the checkboxes inside them edit.
  const sourcesSummary=allSources?'all':selected.length===1?sourceName(selected[0]):`${selected.length} of ${sources.length}`;
  const categoriesSummary=allCategories?'all':categories.length<=2&&categories.length>0?categories.join(', '):`${categories.length} selected`;
  const cov=answer?.coverage;
  const outcome=cov?answerOutcome(cov):null;
  const states=cov?sourceStates(cov,sourceName):[];
  const total=answer?answer.groups.reduce((n,g)=>n+g.results.length,0):0;
  const mainClassName=['knowledge-page',(tab==='graph'||tab==='overview')?'knowledge-page--wide':'',(tab==='graph'&&workspaceMaximized)?'knowledge-page--maximized':''].filter(Boolean).join(' ');
  return <main className={mainClassName}>
    <header><p className="knowledge-eyebrow">Your authorized sources</p><h1>Knowledge</h1><p>Search the knowledge sources you may read; the core checks your access on every request.</p></header>
    <SegmentedControl<KnowledgeTab> ariaLabel="Knowledge view" className="knowledge-tabs" options={tabOptions} value={tab} onChange={chooseTab} tabs={KNOWLEDGE_TAB_IDS}/>
    <div role="tabpanel" id={knowledgePanelId(tab)} aria-labelledby={knowledgeTabId(tab)} tabIndex={0} className="knowledge-panel">
    {tab==='overview'&&<KnowledgeOverviewTab sources={sources} sourcesLoaded={loaded} initialSourceId={overviewSourceId} onSourceChange={setOverviewSourceId}/>}
    {tab==='sources'&&<KnowledgeSources/>}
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
      </div>
      <p className="knowledge-disclosure"><span>Searching {sources.filter(s=>allSources||selected.includes(s.id)).map(s=>s.name).join(', ')||'none'}</span><InfoTip label="Where this query goes">This query will be sent to eligible sources in this selection. Identity-filtered sources receive your source-specific identity and permitted groups.</InfoTip></p>
    </form>
    {cov&&outcome&&<section className="knowledge-card" aria-label="Search coverage"><h2>Search coverage</h2>
      <p className={`knowledge-outcome knowledge-outcome--${outcome}`}>{OUTCOME_TEXT[outcome]}</p>
      <p>{cov.answered.length} of {cov.consulted.length} consulted sources answered.</p>
      <p>{scopeLine(cov)}</p>
      {states.length>0&&<ul className="knowledge-source-states">{states.map(s=><li key={s.kind+s.id}>{s.text}</li>)}</ul>}
      {cov.truncatedResults.length>0&&<p>Some result lists were truncated. Narrow the search for more precise results.</p>}
      {cov.invalidResults.length>0&&<p>Invalid source results were omitted.</p>}<small>Audit reference: {answer?.auditRef}</small>
    </section>}
    {restoredAt!==null&&answer&&cov&&<div className="knowledge-restored-banner" role="status"><span>{`Restored from ${formatRestoredTime(restoredAt)} — Re-run search to refresh`}</span><Button variant="secondary" size="compact" onClick={()=>{const searchCacheKey=knowledgeViewSearch('search','browse',{},submittedSearch);if(isValidPrincipalId(principalId)&&searchCacheKey)clearKnowledgeSessionCacheEntry(principalId,searchCacheKey);void runSearch();}}>Refresh</Button></div>}
    {answer&&cov&&<section className="knowledge-results" aria-label="Results">
      {total===0&&<p className="knowledge-empty" role="status">{emptyAnswerText(cov)}</p>}
      {answer.groups.map((g,gi)=>{const label=sourceName(g.sourceId),groupSource=sources.find(s=>s.id===g.sourceId),canGraph=sourceDeclaresGraph(groupSource),gm=groupMatchView(g),hasReading=Boolean(gm.readAs||gm.rules.length||gm.rerankerNote||gm.hint);return <section className="knowledge-group" key={g.sourceId} aria-labelledby={`knowledge-group-${gi}`}><h2 id={`knowledge-group-${gi}`}>{label}</h2>{hasReading&&<div className="knowledge-reading">{gm.readAs&&<span className="knowledge-reading-kinds">{gm.readAs}</span>}{gm.rules.map((rule,ri)=><span className="knowledge-rating-chip" key={`${ri}-${rule}`}>{rule}</span>)}{gm.rerankerNote&&<span className="knowledge-reading-reranker">{gm.rerankerNote}</span>}{gm.hint&&<p className="knowledge-reading-hint">{gm.hint}</p>}</div>}{!g.results.length?<p>No matching authorized results.</p>:<>
        {gm.noStrongMatch&&<p className="knowledge-no-strong-match" role="status">No strong match</p>}
        <ol className="knowledge-result-list">{g.results.map((h,i)=>{
        const key=`${gi}-${i}`,open=explained.has(key),rows=explain(h,g.sourceId,i+1,g.results.length),rating=ratingView(h),mv=matchView(h,askedQuery);
        return <li className="knowledge-result" key={h.handle+i}>
          <div className="knowledge-tags">{h.contentKind}{h.category?' · '+h.category:''} · {compartmentText(h.compartment)}</div>
          <div className="knowledge-rating" role="group" aria-label={`Rating of result ${i+1}`}>
            <span className="knowledge-rank">Rank {i+1}</span>
            <span className="knowledge-match-summary">{mv.summary}</span>
            {rating.barPercent!==null&&<span className="knowledge-rating-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={rating.barPercent} aria-label={`${rating.barLabel==='rank agreement'?'Rank agreement':'Score'} ${rating.barPercent}% of the best possible`}><span className="knowledge-rating-fill" style={{width:`${rating.barPercent}%`}}/></span>}
            {rating.barPercent!==null&&<span className="knowledge-rating-value">{rating.barPercent}%{rating.barLabel==='rank agreement'?' rank agreement':''}</span>}
            {rating.chips.map(chip=><span className="knowledge-rating-chip" key={chip}>{chip}</span>)}
            {mv.rules.map((rule,ri)=><span className="knowledge-rating-chip" key={`${ri}-${rule}`}>{rule}</span>)}
            {rating.authority&&<span className="knowledge-rating-chip knowledge-rating-authority">{rating.authority}</span>}
            {rating.superseded==='word'&&<span className="knowledge-rating-chip knowledge-rating-superseded">Superseded</span>}
            {rating.superseded==='link'&&<Button variant="secondary" size="compact" className="knowledge-rating-newer" ariaLabel={`Superseded: open the newer version of ${h.title}`} onClick={()=>setReading({handle:h.superseded!.by!,title:`Newer version of ${h.title}`,sourceLabel:label,facts:[]})}>Superseded · open newer</Button>}
            {openedHandles.has(h.handle)&&<span className="knowledge-opened-badge">Opened</span>}
          </div>
          <h3 className="knowledge-result-title"><button type="button" className="knowledge-title" aria-haspopup="dialog" onClick={()=>setReading({handle:h.handle,title:h.title,sourceLabel:label,sourceId:g.sourceId,facts:rows,...(h.original?{originalHandle:h.original,derivedSnippet:h.snippet}:{})})}>{h.title}</button></h3>
          <p className="knowledge-snippet">{h.snippet}</p>
          <div className="knowledge-result-meta"><span>Source: {label}</span>
            <Button variant="secondary" size="compact" ariaExpanded={open} ariaControls={`knowledge-explain-${key}`} ariaLabel={`Why this matched: ${h.title}`} onClick={()=>toggleExplain(key)}>Why this matched</Button>
            {h.original&&<Button variant="secondary" size="compact" ariaLabel={`Preview original attachment: ${h.title}`} onClick={()=>setReading({handle:h.handle,title:h.title,sourceLabel:label,sourceId:g.sourceId,facts:rows,originalHandle:h.original,derivedSnippet:h.snippet,autoLoadAttachment:true})}>Preview original attachment</Button>}
            {canGraph&&<OpenInGraphLink sourceId={g.sourceId} handle={h.handle} state={readState} className="knowledge-result-graph-link" ariaLabel={`Open in graph: ${h.title}`} onClick={()=>markHandleOpened(h.handle)}/>}</div>
          <dl className="knowledge-explain" id={`knowledge-explain-${key}`} hidden={!open}>{rows.map(row=><React.Fragment key={row.term}><dt>{row.term}</dt><dd>{row.detail}</dd></React.Fragment>)}</dl>
        </li>;})}</ol></>}</section>;})}
    </section>}
    {loaded&&sources.length>0&&<div className="knowledge-status-disclosure">
      <Button variant="secondary" size="compact" icon={statusOpen?<ChevronUp size={16}/>:<ChevronDown size={16}/>} ariaExpanded={statusOpen} ariaControls="knowledge-status-region" onClick={()=>setStatusOpen(open=>!open)}>Source status</Button>
      <div id="knowledge-status-region" hidden={!statusOpen}><KnowledgeStatus sources={sources} log={searchLog} label={sourceName}/></div>
    </div>}
    </>}
    </>}
    {reading&&<KnowledgeReader item={reading} onClose={()=>setReading(null)} fullPageState={readState}/>}
    </div>
  </main>;
}
