// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, test, expect, afterEach, beforeEach } from 'vitest';
import { KnowledgePage, KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX } from './KnowledgePage';
import { authenticatedFetch } from '../utils/auth';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth',()=>({authenticatedFetch:vi.fn()}));
const PRINCIPAL='d1111111-1111-4111-8111-111111111111';
const OTHER_PRINCIPAL='d2222222-2222-4222-8222-222222222222';
const source={id:'a1111111-1111-4111-8111-111111111111',name:'Notes',categories:['relaybrain:note'],claimsMode:'asserted'};
const coverage=(extra:Record<string,unknown>={})=>({consulted:[source.id],answered:[source.id],timedOut:[],unavailable:[],refusedBySource:[],refusedByPolicy:[],skipped:[],truncatedResults:[],invalidResults:[],searchedCategories:[{id:source.id,categories:['relaybrain:note']}],archive:{included:false,declaredBy:[source.id]},...extra});
/**
 * The page makes three reads - the caller's principal, the source list and the
 * search - and the mock answers each by its PATH, so the order the effects
 * happen to run in cannot hand one read another's answer.
 */
function serve(answers:{me?:string|null;meGate?:Promise<void>;sources?:unknown;query?:{ok:boolean;body:unknown}}) {
 vi.mocked(authenticatedFetch).mockImplementation(async (input:RequestInfo|URL)=>{
  const url=String(input);
  // Rider: a gate holds the principal read open, so a test can act before it resolves.
  if(url.endsWith('/principals/me')&&answers.meGate)await answers.meGate;
  if(url.endsWith('/principals/me'))return (answers.me===null?{ok:false,status:404,json:async()=>({})}:{ok:true,status:200,json:async()=>({principal:{id:answers.me??PRINCIPAL,kind:'human',handle:'holder',status:'active'}})}) as Response;
  if(url.includes('/knowledge-sources'))return {ok:true,status:200,json:async()=>(answers.sources??{sources:[source]})} as Response;
  if(url.includes('/knowledge-queries'))return {ok:answers.query?.ok??true,status:answers.query?.ok===false?422:200,json:async()=>(answers.query?.body??{coverage:coverage(),groups:[{sourceId:source.id,sourceSlug:'notes',results:[]}],auditRef:'audit'})} as Response;
  throw new Error('unexpected read '+url);
 });
}
const queryBody=()=>{const call=vi.mocked(authenticatedFetch).mock.calls.find(([url])=>String(url).includes('/knowledge-queries'));expect(call).toBeDefined();return JSON.parse(call![1]!.body as string);};
const archivePressed=()=>screen.getByRole('button',{name:'Include archive'}).getAttribute('aria-pressed')==='true';
async function ready(){await screen.findByText(/^Searching /);await waitFor(()=>expect(screen.getByRole('button',{name:'Search'})).not.toBeDisabled());}
/** Let the principal read resolve, so the per-principal key is known before the box is used. */
async function settle(){await waitFor(()=>expect(vi.mocked(authenticatedFetch).mock.calls.some(([url])=>String(url).endsWith('/principals/me'))).toBe(true));await act(async()=>{await new Promise((resolve)=>setTimeout(resolve,25));});}
async function searchFor(text:string){fireEvent.change(screen.getByLabelText('Search knowledge'),{target:{value:text}});fireEvent.click(screen.getByRole('button',{name:'Search'}));await screen.findByLabelText('Search coverage');}
beforeEach(()=>{localStorage.clear();});
afterEach(()=>{cleanup();vi.clearAllMocks();vi.restoreAllMocks();localStorage.clear();});
test('native page submits v2 categories and shows partial coverage before result content',async()=>{
 serve({query:{ok:true,body:{coverage:coverage({partialSources:[{id:source.id,reasons:['deadline']}]}),groups:[{sourceId:source.id,sourceSlug:'notes',results:[]}],auditRef:'audit'}}});
 render(<KnowledgePage/>);
 await ready();
 fireEvent.change(screen.getByLabelText('Search knowledge'),{target:{value:'needle'}});
 fireEvent.click(screen.getByRole('button',{name:/^Categories:/}));fireEvent.click(screen.getByLabelText('All authorized'));
 fireEvent.click(await screen.findByLabelText('relaybrain:note'));
 fireEvent.click(screen.getByRole('button',{name:'Search'}));
 await screen.findByText('Notes: partial (deadline)');
 expect(queryBody()).toMatchObject({protocol_version:2,q:'needle',categories:['relaybrain:note']});
 expect(screen.getByLabelText('Search coverage')).toBeTruthy();
 expect(screen.getByText('No results returned from this incomplete source.')).toBeInTheDocument();
 expect(screen.queryByText('No matching authorized results.')).toBeNull();
 fireEvent.click(screen.getByRole('radio',{name:'By source'}));
 expect(screen.getByText('No results returned from this incomplete source.')).toBeInTheDocument();

 // A manual retry must send the submitted query and filters, even when the
 // reader has edited the field and has not submitted the edit.
 fireEvent.change(screen.getByLabelText('Search knowledge'),{target:{value:'unsent edit'}});
 serve({});
 fireEvent.click(screen.getByRole('button',{name:'Retry search'}));
 await screen.findByText('Complete: every source searched answered in full.');
 const requests=vi.mocked(authenticatedFetch).mock.calls.filter(([url])=>String(url).includes('/knowledge-queries'));
 expect(requests.map(([,init])=>JSON.parse(init!.body as string))).toEqual([queryBody(),queryBody()]);
 expect(screen.getByText('No matching authorized results.')).toBeInTheDocument();
 expect(screen.queryByRole('button',{name:'Retry search'})).toBeNull();
});

test('search refusal shows the opaque audit reference for operator follow-up',async()=>{
 const auditRef='ka_'+'a'.repeat(32);
 serve({sources:{sources:[{id:auditRef,name:'Notes',claimsMode:'asserted'}]},query:{ok:false,body:{message:'Narrow the authorized source selection to at most 16 sources.',auditRef}}});
 render(<KnowledgePage/>);
 await waitFor(()=>expect(screen.getByRole('button',{name:'Search'})).not.toBeDisabled());
 fireEvent.change(screen.getByLabelText('Search knowledge'),{target:{value:'needle'}});
 fireEvent.click(screen.getByRole('button',{name:'Search'}));
 expect(await screen.findByRole('alert')).toHaveTextContent('Audit reference: '+auditRef);
});

// ── Card 3e0ae06e: a cold first search gets the whole budget ──

test('a search sends timeoutMs 8000, the longest the core allows, so a cold first search can answer rows',async()=>{
 serve({});
 render(<KnowledgePage/>);
 await ready();
 await searchFor('needle');
 expect(queryBody().timeoutMs).toBe(8000);
});

// ── Card 40e0e542 (owner ruling E127 (5)): the default scope ──

test('Include archive is OFF by default: the search sends includeArchive false and the coverage line says the archive was excluded',async()=>{
 serve({});
 render(<KnowledgePage/>);
 await ready();
 expect(archivePressed()).toBe(false);
 await searchFor('needle');
 expect(queryBody()).toMatchObject({protocol_version:2,q:'needle',includeArchive:false});
 expect(screen.getByLabelText('Search coverage')).toHaveTextContent('Searched: current knowledge; archive excluded.');
});

test('ticking Include archive sends includeArchive true, says so in coverage, and is remembered for THIS principal only',async()=>{
 serve({query:{ok:true,body:{coverage:coverage({archive:{included:true,declaredBy:[source.id]}}),groups:[],auditRef:'audit'}}});
 const first=render(<KnowledgePage/>);
 await ready();
 // The stored choice needs the principal: let the key resolve before ticking.
 await settle();
 expect(localStorage.getItem(KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX+PRINCIPAL)).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Include archive'}));
 await waitFor(()=>expect(localStorage.getItem(KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX+PRINCIPAL)).toBe('1'));
 await searchFor('needle');
 expect(queryBody()).toMatchObject({protocol_version:2,q:'needle',includeArchive:true});
 expect(screen.getByLabelText('Search coverage')).toHaveTextContent('Searched: current knowledge and the archive.');
 first.unmount();
 // A reload as the same principal restores the choice...
 vi.mocked(authenticatedFetch).mockClear();
 const again=render(<KnowledgePage/>);
 await ready();
 await waitFor(()=>expect(archivePressed()).toBe(true));
 again.unmount();
 // ...and another principal in the same browser starts from the default.
 serve({me:OTHER_PRINCIPAL});
 render(<KnowledgePage/>);
 await ready();
 await settle();
 expect(archivePressed()).toBe(false);
 expect(localStorage.getItem(KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX+OTHER_PRINCIPAL)).toBeNull();
 await searchFor('needle');
 expect(queryBody()).toMatchObject({includeArchive:false});
});

test('storage that throws leaves the default: current knowledge only, and the page still searches',async()=>{
 vi.spyOn(Storage.prototype,'getItem').mockImplementation(()=>{throw new Error('blocked');});
 vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('blocked');});
 serve({});
 render(<KnowledgePage/>);
 await ready();
 await settle();
 expect(archivePressed()).toBe(false);
 fireEvent.click(screen.getByRole('button',{name:'Include archive'}));
 expect(archivePressed()).toBe(true);
 await searchFor('needle');
 expect(queryBody()).toMatchObject({includeArchive:true});
});

// ── Card 40e0e542 rider (the L3 review) ──

test('the coverage line is true in each situation: no declaring source, the default, the opt-in, and an opt-in every declaring source refused',async()=>{
 const cases:[string,Record<string,unknown>,string][]=[
  ['no declaring source',{archive:{included:false,declaredBy:[]}},'Searched: current knowledge (no consulted source declares an archive).'],
  ['no declaring source, opted in',{archive:{included:true,declaredBy:[]}},'Searched: current knowledge (no consulted source declares an archive).'],
  ['the default',{archive:{included:false,declaredBy:[source.id]}},'Searched: current knowledge; archive excluded.'],
  ['the opt-in',{archive:{included:true,declaredBy:[source.id]}},'Searched: current knowledge and the archive.'],
  ['the opt-in, every declaring source refused',{answered:[],refusedBySource:[source.id],archive:{included:true,declaredBy:[source.id]}},'Scope requested: current knowledge and the archive; the archive sources refused.'],
 ];
 for(const [label,extra,line] of cases){
  serve({query:{ok:true,body:{coverage:coverage(extra),groups:[],auditRef:'audit'}}});
  render(<KnowledgePage/>);
  await ready();
  await searchFor('needle');
  expect({label,line:screen.getByLabelText('Search coverage').textContent?.includes(line)}).toEqual({label,line:true});
  cleanup();
 }
});

test('a tick made before GET /principals/me resolves is kept and stored once the principal is known, never overwritten by the stored value',async()=>{
 // A stored "off" from an earlier visit, and a principal read that has not answered yet.
 localStorage.setItem(KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX+PRINCIPAL,'0');
 let release:()=>void=()=>undefined;
 const meGate=new Promise<void>((resolve)=>{release=resolve;});
 serve({meGate,query:{ok:true,body:{coverage:coverage({archive:{included:true,declaredBy:[source.id]}}),groups:[],auditRef:'audit'}}});
 render(<KnowledgePage/>);
 await ready();
 fireEvent.click(screen.getByRole('button',{name:'Include archive'}));
 expect(archivePressed()).toBe(true);
 await act(async()=>{release();});
 // The tick is stored under this principal's key once it is known...
 await waitFor(()=>expect(localStorage.getItem(KNOWLEDGE_INCLUDE_ARCHIVE_KEY_PREFIX+PRINCIPAL)).toBe('1'));
 // ...and the stored "off" never replaced it.
 expect(archivePressed()).toBe(true);
 await searchFor('needle');
 expect(queryBody()).toMatchObject({includeArchive:true});
});

// ── E583: the compact Search tab (one search row, one line of chips) ──

const second={id:'a2222222-2222-4222-8222-222222222222',name:'Design files',categories:['design:spec'],claimsMode:'asserted'};
const chip=(name:RegExp|string)=>screen.getByRole('button',{name});

test('E583 defaults: the chips read all sources, all kinds, all categories, archive off; a default search sends exactly the same body as before the layout change',async()=>{
 serve({sources:{sources:[source,second]}});
 render(<KnowledgePage/>);
 await ready();
 expect(chip('Sources: all')).toBeTruthy();
 expect(chip('Kinds: code, docs, data')).toBeTruthy();
 expect(chip('Categories: all')).toBeTruthy();
 expect(archivePressed()).toBe(false);
 await searchFor('needle');
 expect(queryBody()).toEqual({protocol_version:2,q:'needle',kinds:['code','docs','data'],includeArchive:false,limitPerSource:8,timeoutMs:8000});
});

test('E583 every filter keeps its query parameter: sources, kinds, categories and archive, and each chip reads its selection',async()=>{
 serve({sources:{sources:[source,second]}});
 render(<KnowledgePage/>);
 await ready();
 fireEvent.click(chip(/^Sources:/));
 fireEvent.click(screen.getByLabelText('All authorized'));
 fireEvent.click(screen.getByLabelText('Design files'));
 expect(chip('Sources: Design files')).toBeTruthy();
 fireEvent.click(chip(/^Kinds:/));
 fireEvent.click(screen.getByLabelText('data'));
 expect(chip('Kinds: code, docs')).toBeTruthy();
 fireEvent.click(chip(/^Categories:/));
 const categories=screen.getByRole('dialog',{name:'Categories'});
 fireEvent.click(within(categories).getByLabelText('All authorized'));
 fireEvent.click(within(categories).getByLabelText('design:spec'));
 expect(chip('Categories: design:spec')).toBeTruthy();
 fireEvent.click(chip('Include archive'));
 expect(archivePressed()).toBe(true);
 await searchFor('needle');
 expect(queryBody()).toEqual({protocol_version:2,q:'needle',kinds:['code','docs'],sources:[second.id],categories:['design:spec'],includeArchive:true,limitPerSource:8,timeoutMs:8000});
});

test('E583 the routing line names the searched sources from the same data, and its info tip carries the identity sentence',async()=>{
 serve({sources:{sources:[source,second]}});
 render(<KnowledgePage/>);
 await ready();
 expect(screen.getByText('Searching Notes, Design files')).toBeTruthy();
 fireEvent.click(chip(/^Sources:/));
 fireEvent.click(screen.getByLabelText('All authorized'));
 fireEvent.click(screen.getByLabelText('Notes'));
 expect(screen.getByText('Searching Notes')).toBeTruthy();
 const info=screen.getByRole('button',{name:'Where this query goes'});
 expect(info).toHaveAccessibleDescription(/Identity-filtered sources receive your source-specific identity and permitted groups\./);
});

test('E583 Request a change lives in the Sources popover footer with the same action, and opening its dialog keeps the popover',async()=>{
 serve({sources:{sources:[source]}});
 const base=vi.mocked(authenticatedFetch).getMockImplementation()!;
 vi.mocked(authenticatedFetch).mockImplementation(async(input,init)=>{try{return await base(input,init);}catch{return {ok:false,status:404,json:async()=>({})} as Response;}});
 render(<KnowledgePage/>);
 await ready();
 expect(screen.queryByRole('button',{name:'Request a change'})).toBeNull();
 fireEvent.click(chip(/^Sources:/));
 const popover=screen.getByRole('dialog',{name:'Sources'});
 expect(popover).toHaveTextContent('Missing a Project');
 fireEvent.click(within(popover).getByRole('button',{name:'Request a change'}));
 const filing=await screen.findByRole('dialog',{name:'Request a change'});
 expect(screen.getByRole('dialog',{name:'Sources'})).toBeInTheDocument();
 // A form submitted in that dialog is not the search form: it must not run a search.
 fireEvent.submit(filing.querySelector('form')!);
 await act(async()=>{await new Promise((resolve)=>setTimeout(resolve,25));});
 expect(vi.mocked(authenticatedFetch).mock.calls.some(([url])=>String(url).includes('/knowledge-queries'))).toBe(false);
});

test('E583 a chip popover opens from the keyboard (Enter and Space), moves focus in, is labelled, and Escape closes it and returns focus to the chip',async()=>{
 serve({});
 const user=userEvent.setup();
 render(<KnowledgePage/>);
 await ready();
 const sourcesChip=chip('Sources: all');
 expect(sourcesChip).toHaveAttribute('aria-haspopup','dialog');
 expect(sourcesChip).toHaveAttribute('aria-expanded','false');
 sourcesChip.focus();
 await user.keyboard('{Enter}');
 expect(sourcesChip).toHaveAttribute('aria-expanded','true');
 const popover=screen.getByRole('dialog',{name:'Sources'});
 expect(sourcesChip).toHaveAttribute('aria-controls',popover.id);
 expect(popover).not.toHaveAttribute('aria-modal');
 expect(document.activeElement).toBe(within(popover).getByLabelText('All authorized'));
 await user.keyboard('{Escape}');
 expect(screen.queryByRole('dialog',{name:'Sources'})).toBeNull();
 expect(sourcesChip).toHaveAttribute('aria-expanded','false');
 expect(document.activeElement).toBe(sourcesChip);
 await user.keyboard(' ');
 expect(screen.getByRole('dialog',{name:'Sources'})).toBeInTheDocument();
 expect(document.activeElement).toBe(screen.getByLabelText('All authorized'));
 // Tabbing out of the popover (past its last control) and pressing outside both close it.
 await user.tab();await user.tab();await user.tab();
 expect(screen.queryByRole('dialog',{name:'Sources'})).toBeNull();
 sourcesChip.focus();await user.keyboard('{Enter}');
 expect(screen.getByRole('dialog',{name:'Sources'})).toBeInTheDocument();
 await user.click(document.body);
 expect(screen.queryByRole('dialog',{name:'Sources'})).toBeNull();
});

test('E583 Include archive is a toggle chip: aria-pressed, switched by Space, default off',async()=>{
 serve({});
 const user=userEvent.setup();
 render(<KnowledgePage/>);
 await ready();
 const toggle=chip('Include archive');
 expect(toggle).toHaveAttribute('aria-pressed','false');
 toggle.focus();
 await user.keyboard(' ');
 expect(toggle).toHaveAttribute('aria-pressed','true');
 await user.keyboard('{Enter}');
 expect(toggle).toHaveAttribute('aria-pressed','false');
});

test('E583 Source status is collapsed by default and discloses with aria-expanded; its content is the unchanged panel',async()=>{
 serve({});
 render(<KnowledgePage/>);
 await ready();
 const disclosure=screen.getByRole('button',{name:'Source status'});
 expect(disclosure).toHaveAttribute('aria-expanded','false');
 expect(screen.queryByRole('region',{name:'Source status'})).toBeNull();
 fireEvent.click(disclosure);
 expect(disclosure).toHaveAttribute('aria-expanded','true');
 const region=screen.getByRole('region',{name:'Source status'});
 expect(document.getElementById(disclosure.getAttribute('aria-controls')!)).toContainElement(region);
 expect(within(region).getByText('Not shown here')).toBeTruthy();
 fireEvent.click(disclosure);
 expect(disclosure).toHaveAttribute('aria-expanded','false');
 expect(screen.queryByRole('region',{name:'Source status'})).toBeNull();
});

test('E583 nested dialog, real events: a press or focus inside the Request a change dialog keeps the popover; its scrim closes only the dialog and focus returns to its opener; its target carries the sources',async()=>{
 serve({sources:{sources:[source]}});
 const base=vi.mocked(authenticatedFetch).getMockImplementation()!;
 vi.mocked(authenticatedFetch).mockImplementation(async(input,init)=>{try{return await base(input,init);}catch{return {ok:false,status:404,json:async()=>({})} as Response;}});
 const user=userEvent.setup();
 render(<KnowledgePage/>);
 await ready();
 await user.click(chip(/^Sources:/));
 const opener=within(screen.getByRole('dialog',{name:'Sources'})).getByRole('button',{name:'Request a change'});
 await user.click(opener);
 const filing=await screen.findByRole('dialog',{name:'Request a change'});
 // The target names the page's sources: the dialog asks for Projects, not for a Service id.
 expect(within(filing).getByText('Projects to read')).toBeTruthy();
 expect(within(filing).queryByLabelText(/Knowledge Service id/)).toBeNull();
 // A press and a focus move inside the other dialog are not outside the popover.
 await user.click(within(filing).getByLabelText(/^Reason/));
 expect(document.activeElement).toBe(within(filing).getByLabelText(/^Reason/));
 expect(screen.getByRole('dialog',{name:'Sources'})).toBeInTheDocument();
 // The scrim closes the change dialog only; focus goes back to the button that opened it.
 await user.click(filing.parentElement!);
 expect(screen.queryByRole('dialog',{name:'Request a change'})).toBeNull();
 expect(screen.getByRole('dialog',{name:'Sources'})).toBeInTheDocument();
 expect(document.activeElement).toBe(opener);
});

test('E583 the Sources popover offers Request a change only once the source list has loaded',async()=>{
 let release:()=>void=()=>undefined;
 const gate=new Promise<void>((resolve)=>{release=resolve;});
 serve({});
 const base=vi.mocked(authenticatedFetch).getMockImplementation()!;
 vi.mocked(authenticatedFetch).mockImplementation(async(input,init)=>{if(String(input).includes('/knowledge-sources'))await gate;return base(input,init);});
 render(<KnowledgePage/>);
 fireEvent.click(await screen.findByRole('button',{name:/^Sources:/}));
 expect(screen.queryByRole('button',{name:'Request a change'})).toBeNull();
 await act(async()=>{release();});
 await waitFor(()=>expect(screen.getByRole('button',{name:'Request a change'})).toBeInTheDocument());
});

test('keeps Search as default tab when ?tab= is omitted, opens All sources Overview on ?tab=overview, and respects ?source=<id>', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return { ok: true, status: 200, json: async () => ({ principal: { id: PRINCIPAL, kind: 'human', handle: 'holder', status: 'active' } }) } as Response;
    if (url.includes('/knowledge-sources')) return { ok: true, status: 200, json: async () => ({ sources: [source] }) } as Response;
    if (url.includes('/knowledge-source-content-statistics/all')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          schemaVersion: 'rh.knowledge-source.content-statistics/1',
          mode: 'all',
          audience: 'own',
          sources: [{ sourceId: source.id, sourceName: source.name, inProcess: false, status: 'ok', summaryCount: 13, notesCount: 12, documentsCount: 1 }],
          combined: { sourcesTotal: 1, sourcesOnline: 1, sourcesUnsupported: 0, sourcesUnavailable: 0, externalSourcesTotal: 1, externalSourcesOnline: 1, externalSourcesUnavailable: 0, searchableObjects: 13, boardReports: 0, boardReportsPinned: 0, boardTasks: 0, boardTasksOpen: 0, boardTasksCompleted: 0, boardProjects: 0, boardSkills: 0, externalNotes: 12, externalDocuments: 1, boardSearchCoverage: null },
          growth: { granularity: 'week', windowDays: 90, bucketDates: [], series: [] },
        }),
      } as Response;
    }
    if (url.includes('/knowledge-source-content-statistics/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          schemaVersion: 'rh.knowledge-source.content-statistics/1',
          sourceId: source.id,
          sourceName: source.name,
          audience: 'own',
          supported: true,
          indexComplete: true,
          indexUpdatedAt: null,
          readable: { notes: 12, mocs: 2, documents: 1, wikilinkEdges: 8, orphans: 0, byTier: { shared: 12, public: 0, groups: 0, projects: 0, personal: 0, sources: 0 } },
          digestion: { available: false },
        }),
      } as Response;
    }
    throw new Error('unexpected read ' + url);
  });
  window.history.replaceState(null, '', '/knowledge?tab=overview');
  const { unmount } = render(<KnowledgePage />);
  expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  expect(await screen.findByRole('heading', { name: 'Knowledge overview — All sources' })).toBeInTheDocument();
  unmount();

  window.history.replaceState(null, '', `/knowledge?tab=overview&source=${source.id}`);
  render(<KnowledgePage />);
  expect(await screen.findByRole('heading', { name: source.name })).toBeInTheDocument();
  expect(await screen.findByText('Readable notes')).toBeInTheDocument();
  window.history.replaceState(null, '', '/');
});

test('unwraps untrusted sentinels in human search titles and quoted snippets safely', async () => {
  serve({
    query: {
      ok: true,
      body: {
        coverage: coverage(),
        groups: [
          {
            sourceId: source.id,
            sourceSlug: 'notes',
            results: [
              {
                ref: 'rb:111',
                title: 'BEGIN_UNTRUSTED_rb_0123456789abcdef\nReadable Note Title\nEND_UNTRUSTED_rb_0123456789abcdef',
                snippet: 'BEGIN_UNTRUSTED_DATA_fedcba9876543210 <img src=x onerror=alert(1)> Clean quote text END_UNTR',
                contentKind: 'note',
                score: 0.9,
              },
            ],
          },
        ],
        auditRef: 'ka_sentinel_test',
      },
    },
  });
  const { container } = render(<KnowledgePage />);
  await ready();
  await searchFor('Readable');
  expect(await screen.findByRole('button', { name: 'Readable Note Title' })).toBeInTheDocument();
  const quote = screen.getByText('<img src=x onerror=alert(1)> Clean quote text');
  expect(quote.tagName).toBe('BLOCKQUOTE');
  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).not.toContain('BEGIN_UNTRUSTED_');
  expect(container.textContent).not.toContain('END_UNTR');
});

test('mixed coverage keeps fast Board hits visible during scoped retry of incomplete source and aborts stale search on supersede', async () => {
  const boardId = 'b1111111-1111-4111-8111-111111111111';
  const rbId = source.id;
  const boardSrc = { id: boardId, name: 'RelayHall Board', slug: 'board', inProcess: true, categories: [] };
  const rbSrc = { ...source, name: 'RelayBrain' };
  const boardHit = {
    handle: 'kh.board.1', title: 'Fast Board Note', snippet: 'Immediate fast hit', contentKind: 'docs',
    compartment: 'reports', score: 0.9,
  };
  const rbHit = {
    handle: 'kh.rb.1', title: 'Warm RelayBrain Note', snippet: 'Recovered on scoped retry', contentKind: 'docs',
    category: 'relaybrain:note', compartment: 'shared', score: 0.88,
  };

  let mode: 'initial' | 'hold-retry' | 'abort-check' = 'initial';
  let releaseRetry!: (res: Response) => void;
  const querySignals: AbortSignal[] = [];

  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) {
      return { ok: true, status: 200, json: async () => ({ principal: { id: PRINCIPAL, kind: 'human', handle: 'holder', status: 'active' } }) } as Response;
    }
    if (url.includes('/knowledge-sources')) {
      return { ok: true, status: 200, json: async () => ({ sources: [boardSrc, rbSrc] }) } as Response;
    }
    if (url.includes('/knowledge-queries')) {
      if (init?.signal) querySignals.push(init.signal);
      if (mode === 'hold-retry') {
        return new Promise<Response>((resolve) => { releaseRetry = resolve; });
      }
      if (mode === 'abort-check') {
        return new Promise<Response>(() => { /* intentionally unsettled until aborted */ });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          coverage: {
            consulted: [boardId, rbId],
            answered: [boardId, rbId],
            timedOut: [],
            unavailable: [],
            refusedBySource: [],
            refusedByPolicy: [],
            skipped: [],
            partialSources: [{ id: rbId, reasons: ['deadline'], deadlineFired: 'source_deadline' }],
            truncatedResults: [],
            invalidResults: [],
            searchedCategories: [{ id: boardId, categories: 'all' }, { id: rbId, categories: ['relaybrain:note'] }],
            archive: { included: false, declaredBy: [rbId] },
          },
          groups: [
            { sourceId: boardId, sourceSlug: 'board', results: [boardHit] },
            { sourceId: rbId, sourceSlug: 'relaybrain', results: [] },
          ],
          auditRef: 'ka_' + '1'.repeat(32),
        }),
      } as Response;
    }
    throw new Error('unexpected read ' + url);
  });

  render(<KnowledgePage />);
  await ready();
  await searchFor('cold semantic check');

  // Fast Board result renders alongside source_deadline diagnostic and both retry buttons
  expect(await screen.findByRole('button', { name: 'Fast Board Note' })).toBeVisible();
  expect(screen.getByText('RelayBrain: partial (deadline; source cold/internal budget reached)')).toBeInTheDocument();
  const scopedBtn = screen.getByRole('button', { name: 'Retry incomplete sources' });
  expect(scopedBtn).toBeEnabled();

  mode = 'hold-retry';
  fireEvent.click(scopedBtn);

  // While scoped retry is in flight, fast Board result MUST remain visible and request MUST scope to [rbId] only
  expect(screen.getByRole('button', { name: 'Fast Board Note' })).toBeVisible();
  const retryReq = vi.mocked(authenticatedFetch).mock.calls.filter(([u]) => String(u).includes('/knowledge-queries')).at(-1)!;
  expect(JSON.parse(retryReq[1]!.body as string)).toMatchObject({ q: 'cold semantic check', sources: [rbId] });

  releaseRetry({
    ok: true,
    status: 200,
    json: async () => ({
      coverage: {
        consulted: [rbId],
        answered: [rbId],
        timedOut: [],
        unavailable: [],
        refusedBySource: [],
        refusedByPolicy: [],
        skipped: [],
        truncatedResults: [],
        invalidResults: [],
        searchedCategories: [{ id: rbId, categories: ['relaybrain:note'] }],
        archive: { included: false, declaredBy: [rbId] },
      },
      groups: [{ sourceId: rbId, sourceSlug: 'relaybrain', results: [rbHit] }],
      auditRef: 'ka_' + '2'.repeat(32),
    }),
  } as Response);

  expect(await screen.findByText('Complete: every source searched answered in full.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Fast Board Note' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Warm RelayBrain Note' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Retry incomplete sources' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry search' })).toBeNull();

  // Leaving the Search tab or submitting a superseding query cancels an earlier in-flight request via AbortSignal
  mode = 'abort-check';
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'first unsettled' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await waitFor(() => expect(querySignals.length).toBeGreaterThanOrEqual(3));
  const pendingTabSignal = querySignals.at(-1)!;
  expect(pendingTabSignal.aborted).toBe(false);
  fireEvent.click(screen.getByRole('tab', { name: 'Sources' }));
  expect(pendingTabSignal.aborted).toBe(true);
  fireEvent.click(screen.getByRole('tab', { name: 'Search' }));

  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'second unsettled' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await waitFor(() => expect(querySignals.length).toBeGreaterThanOrEqual(4));
  const pendingSubmitSignal = querySignals.at(-1)!;
  expect(pendingSubmitSignal.aborted).toBe(false);
  mode = 'initial';
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'third supersedes' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Knowledge search' }));
  await screen.findByLabelText('Search coverage');
  expect(pendingSubmitSignal.aborted).toBe(true);
});
