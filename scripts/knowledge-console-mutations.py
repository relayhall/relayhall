#!/usr/bin/env python3
"""Mutation drill for the Knowledge search console (card 1fd5de08, line 1, owner
ruling E428).

Each control below edits one literal anchor (or, for a rule enforced at more
than one site, one anchor per site: ALSO_ENFORCED) in a disposable copy of the
tree and runs the console's suites, the live one against a REAL disposable PostgreSQL
through the production router and the MCP ingress:

  backend/src/__tests__/knowledgeConsoleLive.test.ts           (two Accounts, router + MCP + stub source)
  frontend/src/pages/KnowledgePage.console.test.tsx             (the console page, vitest)
  frontend/src/components/knowledge/KnowledgeReader.test.tsx    (the shared reader, vitest)
  frontend/src/components/knowledge/markdown/knowledgeMarkdown.test.ts  (the note renderer and its sanitiser, vitest)
  frontend/src/components/knowledge/markdown/diagramFrame.test.ts       (the isolated diagram frame, vitest)
  frontend/src/pages/KnowledgeReadPage.test.tsx                 (the full-page reader, vitest)
  frontend/src/components/knowledge/KnowledgeNotes.test.tsx     (the Notes explorer, vitest)
  frontend/src/components/knowledge/KnowledgeBrowse.test.tsx    (Browse, knowledge views slice S4, vitest)

The first three controls remove a core arm the console relies on: the selector
limb of the source list, the selector limb of the search fan-out, and the
selector arm of the get route. Since card bb88d00b the fan-out's selector limb
is enforced three times: in the candidate query's SQL (V-85, before the scan
bound), in the candidate admission (before the 512-candidate cap) and again in
the executor's selection, so its control withdraws it everywhere it is
enforced. Each must redden the live tests that show a
caller without access to a source seeing nothing from it. The next four break
the page or the reader: filter results on the client, drop a fact from the
explain view, drop a degraded source from the coverage lines, and render the
Raw view's source bytes as markup.

Since KV-1 (card d1063d31) the reader shows a note as RENDERED Markdown by
default, and the plain-text `<pre>` serves only the Raw view and a binary
window. Seven controls attack that default path, each through the reader
where a reader test can see it: the renderer's output inserted without the
sanitiser; the sanitiser keeping event handlers; the sanitiser's URL rule
dropped; a drawn diagram inlined as markup instead of a `data:` image; the
frame's answer used without the output pass; and either side of the frame
protocol accepting a message from any window and origin.

Seven more reach every other place where note or source bytes meet the DOM
(review round 3): the full page's Raw view as markup; the loading fallback of
the page and of the side panel as markup (the gate in their tests holds the
renderer chunk); a code block's or a diagram's source put in unescaped; the
full-page link built without its encoding; and a reference link made for an id
that is not a UUID. The full page shares the failure map, so the two failure-map
controls that redden a page test declare it too.

Review round 3c adds 59 more (CENSUS_CONTROLS): every place the full page,
the side panel, the console's results and the Notes explorer show note, source
or answer text as React text (titles and the table of contents with their
entities decoded, source names, facts, tags, snippets, references, the core's
own failure words), each rendered as markup instead. Their suites carry one
test per place, each holding a markup-shaped value that must stay text. Values
that pass a pattern admitting no markup and the code's own literals have none.

Browse (card 864da0f4, knowledge views slice S4) adds eleven (S4_CONTROLS): every
place Browse shows source or core text rendered as markup, the link index state
shown as a failure, an "updated" order offered, and the paging guards (re-arm
after a failure, read past a seen cursor, no ceiling, two reads in flight).

The rest hold the ONE failure map the reader and the console share
(knowledgeModel.ts classifyKnowledgeFailure), one control per class of code the
knowledge routes answer with. Two keep the access concealment: an access
refusal shown as a generic failure, and an access refusal that names its cause.
Six send a class to the wrong state: a transient code, an unreadable source
answer, a link that is no longer valid, content that changed, the caller's own
search input, and an unknown code each shown as the access sentence. One drops
the read receipt's UUID form of the audit reference, and one drops a v1
answer's compartment from the reader.

Before any suite runs, the mutated frontend copy must type-check (`tsc
--noEmit`, incremental across the runs): a control whose mutant does not
compile proves nothing, so it stops the drill as an error, as does an anchor
that does not match exactly once. The check keeps every rule of the project's
tsconfig except the two unused-declaration rules: a mutant that removes the
only use of a constant (the failure-map controls do) is still a valid program.

Every anchor must match exactly once, checked before any suite runs, so a
site that moves or disappears fails the drill instead of leaving a control
that withdraws nothing. Every control runs, whatever an earlier one did: the
drill reports EVERY survivor and every inconclusive run, and exits non-zero if
there is any (3 when a run was inconclusive and none survived).

Each run gets one of three verdicts:
  RED           every test ran, and exactly the declared tests failed, each at
                an assertion.
  MISS          every test ran to an assertion, and the failed set is not the
                declared set (none failed, or others did).
  INCONCLUSIVE  the suites did not reach the declared assertions (a timeout, a
                compile error, a suite that did not load, an unreachable
                database, a test that failed by a thrown error). No verdict on
                the control; the drill still fails (exit status 3).
A jest failure is at an assertion when its message carries `expect(`; a vitest
failure when every message is an assertion's own (`expected ...`; after the
assertion's own message, the chai shape `<message>: expected <x> [not ]to ...`;
or a jest-dom matcher's `expect(element)...`) or a Testing Library query that
found nothing (`Unable to find ...`), because the vitest JSON report carries
the message without the error's name. Every control declares a
different set, so no two can be satisfied by one assertion. The source tree is
never edited: its bytes are fingerprinted before and after.

Every run (the baseline and each control) starts on the SAME fresh database:
a template is built once by loading the base schema and running every
migration into a new, empty database, and before each run the named database
is dropped and recreated from it. With the selector limb withdrawn the
fan-out selects every visible knowledge source, so on the full tier's job
database, which holds every source the earlier steps registered (the default
search scope drill among them), the search was refused as too broad and tests
outside the control's declared set went red for that reason, not for the
mutation. The template is never a copy of the named database; the named
database is copied aside first and restored from that copy at the end, so the
job's later steps see it unchanged.

The backend and frontend dependencies must both be installed (`npm ci` in
backend/ and frontend/); the copy links both node_modules directories.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/knowledge-console-mutations.py --output-dir /tmp/knowledge-console-drill
  python3 scripts/knowledge-console-mutations.py --describe   # checks every anchor, no database
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITES = ['src/__tests__/knowledgeConsoleLive.test.ts']
FRONTEND_SUITES = ['src/pages/KnowledgePage.console.test.tsx', 'src/components/knowledge/KnowledgeReader.test.tsx',
                   'src/components/knowledge/markdown/knowledgeMarkdown.test.ts',
                   'src/components/knowledge/markdown/diagramFrame.test.ts', 'src/pages/KnowledgeReadPage.test.tsx',
                   'src/components/knowledge/KnowledgeNotes.test.tsx', 'src/components/knowledge/KnowledgeBrowse.test.tsx']
ROUTE = 'backend/src/routes/knowledge.ts'
EXECUTOR = 'backend/src/services/KnowledgeFanoutExecutor.ts'
ARMS = 'backend/src/services/KnowledgeArmEvaluator.ts'
ADMISSION = 'backend/src/services/KnowledgeCandidateAdmission.ts'
PAGE = 'frontend/src/pages/KnowledgePage.tsx'
MODEL = 'frontend/src/components/knowledge/knowledgeModel.ts'
READER = 'frontend/src/components/knowledge/KnowledgeReader.tsx'
RENDERER = 'frontend/src/components/knowledge/markdown/knowledgeMarkdown.ts'
VIEW = 'frontend/src/components/knowledge/markdown/KnowledgeMarkdownView.tsx'
CLIENT = 'frontend/src/components/knowledge/markdown/diagramFrameClient.ts'
PROTOCOL = 'frontend/src/components/knowledge/markdown/diagramProtocol.ts'
READ_PAGE = 'frontend/src/pages/KnowledgeReadPage.tsx'
READ_LINKS = 'frontend/src/components/knowledge/knowledgeRead.ts'
NOTES = 'frontend/src/components/knowledge/knowledgeNotes.ts'
NOTES_VIEW = 'frontend/src/components/knowledge/KnowledgeNotes.tsx'
BROWSE = 'frontend/src/components/knowledge/KnowledgeBrowse.tsx'
BROWSE_MODEL = 'frontend/src/components/knowledge/knowledgeBrowse.ts'
PROPERTIES = 'frontend/src/components/knowledge/KnowledgeNoteProperties.tsx'

L_LIST = ('(1) the queryable set the console lists each Account lists only the sources its selector covers, and the '
          'other source is absent from the bytes')
L_HOLDER = '(2) a caller without access to a source sees no results from it the holder gets results from both sources through the console body'
L_OUTSIDER = ('(2) a caller without access to a source sees no results from it the outsider gets SHARED only: PRIVATE '
              'is never consulted, never dialed, and named nowhere in the answer')
L_READ = ("(4) the reader opens a result only for a caller who may read it the holder's PRIVATE handle, presented by "
          'the outsider, is refused like a forged handle and never dialed; the holder opens it')
L_WITHDRAWN = ('(5) access withdrawn takes effect on the next search and the next read once the holder loses PRIVATE, '
               'the next search has no PRIVATE result and an earlier handle is refused')
P_ROWS = ('results: every row the core returned, with its source and score, in the core order both rows render in '
          'order, each naming its source and score; nothing is dropped or reordered on the client')
P_NONE = ('the explain view says so when none of the words are in the snippet, and names a section of a larger item')
P_EXPLAIN = 'the explain view is built from the fields the answer carries and makes no further request'
P_PARTIAL = ('honest states a source that answered nothing complete is named with what happened, and the verdict says '
             'partial')
R_SAME = ('refusals and failures an access refusal reads as the ONE access sentence that names no cause, with its '
          'audit reference, no content and no Retry')
R_TRANSIENT = ('refusals and failures a source that is unavailable for now says so and offers Retry, never the access '
               'sentence')
R_INVALID = ('refusals and failures a source answer that could not be read says so and offers Retry, never the access '
             'sentence')
R_STALE = ('refusals and failures a link that is no longer valid sends the reader back to search, never the access '
           'sentence')
R_UNKNOWN = 'refusals and failures an unknown refusal is a generic failure with Retry, never the access sentence'
R_V1 = 'reading a legacy (v1) answer shows its compartment'
P_REFUSED = 'honest states a refused search shows the core message and its audit reference, and no results'
P_AUDIT = 'honest states a refused search keeps its audit reference in either form the core mints'
P_TRANSIENT = 'honest states a search the service cannot answer now says so and offers Retry, which searches again'
P_ACCESS = 'honest states a search refused for access shows the one access sentence and no Retry'
P_UNKNOWN = 'honest states an unknown search failure is a generic failure with Retry, never the access sentence'
P_LIST_RETRY = 'honest states a source list that fails to load offers Retry, which reads the list again'
R_CHANGED = 'refusals and failures content that changed between windows has its own words'
R_READS = ('reading reads the sealed handle through GET /knowledge-contents only, and shows the bytes rendered '
           '(sanitised) or raw')
R_DIAGRAM = ('reading a drawn diagram is shown as a data: image, never as markup in the panel; its source stays as code')
M_MEDIA = 'rendering raw HTML images and media are removed, so nothing is fetched'
M_URL_RULE = ('raw HTML links (m1, m3) a raw link to anything but http(s), mailto or an in-note anchor loses its href')
M_INERT = 'sanitisation (no script execution, no javascript: links) payload is inert after rendering: '
# The corpus payloads the sanitiser alone makes inert: raw HTML. The other seven (the Markdown links and image to
# javascript:/data:, the reference link, and <BODY ONLOAD>) are inert before it: the link and image renderers never
# emit such a URL, and the HTML parser drops a body tag inside the reader's container.
RAW_HTML_PAYLOADS = (
    '<script>alert(1)</script>',
    '<SCRIPT SRC=https://xss.example/xss.js></SCRIPT>',
    '<IMG SRC="javascript:alert(\'XSS\');">',
    '<IMG SRC=javascript:alert(&quot;XSS&quot;)>',
    '<IMG """><SCRIPT>alert("XSS")</SCRIPT>">',
    '<IMG SRC=# onmouseover="alert(\'xxs\')">',
    '<img src=x onerror="&#0000106&#0000097&#0000118&#0000097&#0000115&#0000099&#0000114&#0000105&#0000112&#0000116&#0000058alert(1)">',
    '<a href="jav&#x09;ascript:alert(1)">tab</a>',
    '<a href=" &#14;  javascript:alert(1)">space</a>',
    '<a href="JaVaScRiPt:alert(1)">case</a>',
    '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">data</a>',
    '<a href="vbscript:msgbox(1)">vb</a>',
    '<svg onload=alert(1)>',
    '<svg><script>alert(1)</script></svg>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<iframe src="javascript:alert(1)"></iframe>',
    '<object data="javascript:alert(1)"></object>',
    '<embed src="javascript:alert(1)">',
    '<form action="javascript:alert(1)"><button>go</button></form>',
    '<input type="text" value="x" onfocus="alert(1)" autofocus>',
    '<div style="background:url(javascript:alert(1))">style</div>',
    '<details open ontoggle=alert(1)>',
    '<a href="#" onclick="alert(1)">click</a>',
    '<div id="root" class="modal-overlay">clobber</div>',
    '<base href="https://evil.example/">',
    '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
    '<style>body{display:none}</style>',
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
    '<a href="https://ok.example" onmouseover="alert(1)">ok</a>',
)
# The corpus payloads that carry an event handler on a tag the sanitiser keeps.
HANDLER_PAYLOADS = (
    '<details open ontoggle=alert(1)>',
    '<a href="#" onclick="alert(1)">click</a>',
    '<a href="https://ok.example" onmouseover="alert(1)">ok</a>',
)
P_RAW_PAGE = 'a deep link Raw shows the exact text, and the page title comes back as its own heading'
P_FALLBACK = 'a deep link while the renderer is still loading, the note is shown as text, never as markup'
P_DEEP_LINK = ('a deep link loads the note through GET /knowledge-contents with the handle from the link, rendered, with a '
               'table of contents')
P_LINKS = ('the links panel is capability-aware (design B6) a declaring source gets outgoing links, backlinks and '
           'references, each note at its own full-page link')
P_PAGE_ACCESS = ('the page refusal comes only from the get read five refused codes are one page state that names no code '
                 '(403 {"success":false,"refused":"not_authorized","protocol_version":2,"status":"refused","code":"refused",'
                 '"auditRef":"22222222-2222-4222-8222-222222222222"})')
P_PAGE_TRANSIENT = 'the page refusal comes only from the get read a source that is unavailable for now offers Retry, not the refusal'
R_FALLBACK = 'reading while the renderer is still loading, the note is shown as text, never as markup'
R_FULL_PAGE = 'reading the side panel offers "Open full page" at the note\'s own link (S1), from the read\'s provenance'
M_CODE = 'rendering code is highlighted with spans and classes only; an unknown language stays plain'
M_DIAGRAM_TEXT = ('diagram pre-check (design \u00a76.1 control 3) a diagram keeps its source as text in the placeholder, '
                  'whatever markup it holds')
F_SHAPE = ('message checks the dashboard accepts an answer only from the frame window, from an opaque origin, in the '
           'exact shape')
F_FRAME_SHAPE = 'message checks the frame accepts a request only from its parent, from the dashboard origin, in the exact shape'
F_READY = ("the frame element (isolation) a ready frame gets the request; its answer passes the output pass; another "
           "window's answer is ignored")
F_ENTRY = ('the frame entry (review round 1, m6) the frame draws only for its parent posting from the dashboard origin; '
           'a message from any other origin is ignored')
R_RETRY = 'refusals and failures an unreachable service offers Retry, which reads again'
R_PANEL = 'the panel closes on its button, on Escape and on the scrim, never on a click inside'

# Link browsing (card dc72ced5, knowledge views design v5 section 5, slice S2): the link rewrite before the
# sanitiser (the design's mutant: rewrite after it), the sanitiser keeping only this render's reader links, the reader
# resolving no name, the one links read on a refused get, the link index update, and every new place link browsing
# shows source text. Each declares exactly the drill-suite tests its mutant reddened (measured on the candidate).
S2_CONTROLS = [
    ('rewrite wikilinks after the sanitiser', RENDERER,
     '  return { html: sanitizeKnowledgeHtml(raw, readerHrefs), headings, diagrams, unresolvedLinks };',
     '  return { html: sanitizeKnowledgeHtml(raw, readerHrefs).replace(/<span class="kn-link-unavailable kn-wikilink-unavailable"[^>]*>([^<]*)<\\/span>/g, (_m, t: string) => `<a href="${t}" data-kn-link="">${t}</a>`), headings, diagrams, unresolvedLinks };',
     {'bounded link paging (review round 1, B1) a grey link while more pages remain says plainly it is not loaded yet, and reads nothing for it', 'link browsing (S2) a grey link says it is not loaded yet; the next links page then opens a later link, at its heading', 'link browsing (S2) a links failure leaves the note and its wikilinks grey, with the panel saying links are not available', 'link browsing (S2) wikilinks a links page released become reader links before the sanitiser; the rest is grey; a javascript: raw stays dead', 'link browsing before the link index is present (not_available_yet) outgoing links and backlinks both say they come with the link index update; body links stay grey; no error, no "no links"', 'link browsing: the wikilink rewrite (S2) a javascript: raw stays dead: it opens the reader page the source released, never a javascript: URL', 'link browsing: the wikilink rewrite (S2) a released wikilink becomes a reader link with its alias as text; anything else is grey text that says why', "link browsing: the wikilink rewrite (S2) a wikilink's text is shown as text, whatever markup it holds"}),
    ('keep any reader-shaped href the note wrote', RENDERER,
     "    const rewritten = element.tagName === 'A' && target !== null && rewrittenHrefs.has(target);",
     "    const rewritten = element.tagName === 'A' && target !== null && (rewrittenHrefs.has(target) || target.startsWith('/knowledge/read?'));",
     {'link browsing: the wikilink rewrite (S2) the rewrite runs before the sanitiser: a note cannot write its own reader link or mark an anchor as released'}),
    ("put a wikilink's text in unescaped", RENDERER,
     '          const text = escapeHtml(wikilinkText(body));',
     '          const text = wikilinkText(body);',
     {"link browsing: the wikilink rewrite (S2) a wikilink's text is shown as text, whatever markup it holds"}),
    ('put a vault image name in unescaped', RENDERER,
     'Image (not shown here): ${escapeHtml(name.trim())}</span>`;',
     'Image (not shown here): ${name.trim()}</span>`;',
     {'link browsing: the wikilink rewrite (S2) a vault image name is shown as text, whatever markup it holds'}),
    ('resolve a wikilink by its name, not the released text', READ_PAGE,
     '    return { hrefFor: (raw: string) => targets.get(raw) ?? null };',
     "    return { hrefFor: (raw: string) => targets.get(raw) ?? [...targets.entries()].find(([k]) => k.split('|')[0].trim().toLowerCase() === raw.split('|')[0].trim().toLowerCase())?.[1] ?? null };",
     {'link browsing (S2) a grey link says it is not loaded yet; the next links page then opens a later link, at its heading', 'link browsing (S2) wikilinks a links page released become reader links before the sanitiser; the rest is grey; a javascript: raw stays dead'}),
    ('ask the links read on any refused get', READ_PAGE,
     '  const probeMap = accessRefused && sourcesKnown && sourceDeclaresOutgoingLinks(source);',
     "  const probeMap = doc.status === 'failed' && handle !== '' && sourcesKnown;",
     {'link browsing (S2) a refused get on a source without the links read asks no links read; a retired key or an outage never does'}),
    ('show the link index update as links unavailable', MODEL,
     "    if (code === 'not_available_yet') return make('request', LINK_INDEX_PENDING_TEXT, false);",
     "    if (code === 'not_available_yet') return make('request', 'This source does not support note link navigation.', false);",
     {'link browsing (S2) the backlinks part says the link index update is pending; outgoing links and the page still show', 'link browsing before the link index is present (not_available_yet) outgoing links and backlinks both say they come with the link index update; body links stay grey; no error, no "no links"'}),
    ('render the outgoing links: title as markup', READ_PAGE,
     'entry.handle)}>{cleanKnowledgeTitle(entry.title)}</Link>',
     'entry.handle)}><span dangerouslySetInnerHTML={{ __html: String(cleanKnowledgeTitle(entry.title)) }} /></Link>',
     {'note and source text on the full page is shown as text (review round 3c) a map of content entry title is shown as text', 'note and source text on the full page is shown as text (review round 3c) an outgoing link title is shown as text'}),
    ('render the outgoing links: compartment as markup', READ_PAGE,
     '<span className="knowledge-read-link-meta">{compartmentText(entry.compartment)}</span>',
     '<span className="knowledge-read-link-meta" dangerouslySetInnerHTML={{ __html: String(compartmentText(entry.compartment)) }} />',
     {'note and source text on the full page is shown as text (review round 3c) an outgoing link compartment is shown as text'}),
    ('render the map of content eyebrow source name as markup', READ_PAGE,
     '<p className="knowledge-read-eyebrow">{`Knowledge · ${sourceName}`}</p>',
     '<p className="knowledge-read-eyebrow" dangerouslySetInnerHTML={{ __html: `Knowledge · ${sourceName}` }} />',
     {'note and source text on the full page is shown as text (review round 3c) the map of content eyebrow shows the source name as text'}),
    ('render the trail step titles as markup', READ_PAGE,
     'state={{ knReadTrail: trail.slice(0, index), ...originState(origin) }}>{cleanKnowledgeTitle(step.title)}</Link>',
     'state={{ knReadTrail: trail.slice(0, index), ...originState(origin) }}><span dangerouslySetInnerHTML={{ __html: String(cleanKnowledgeTitle(step.title)) }} /></Link>',
     {'note and source text on the full page is shown as text (review round 3c) a trail step title is shown as text'}),
    ("render the trail's current title as markup", READ_PAGE,
     '<li aria-current="page">{title}</li>',
     '<li aria-current="page" dangerouslySetInnerHTML={{ __html: String(title) }} />',
     {'note and source text on the full page is shown as text (review round 3c) the trail shows the current note title (decoded heading text) as text'}),
    ('re-arm the automatic links read after a failure', READ_PAGE,
     '        walk.blocked = true;\n        setOutgoing({ ...current, loadingMore: false, moreFailed: true });',
     '        setOutgoing({ ...current, loadingMore: false });',
     {'bounded link paging (review round 1, B1) a failing next page is read automatically exactly once; the pages already read stay; the button retries', 'bounded link paging (review round 1, B1) a protocol error on page 2 keeps page 1 and says the rest could not be read'}),
    ('read on past a cursor the walk has already seen', READ_PAGE,
     '      if (result.page.truncated && (!next || walk.seen.has(next))) {',
     '      if (result.page.truncated && !next) {',
     {'bounded link paging (review round 1, B1) a cursor already seen earlier in the walk stops it too', 'bounded link paging (review round 1, B1) a source that gives the same cursor again stops the walk: no loop, no button'}),
    ('no ceiling on automatic links reads', READ_PAGE,
     '      if (walk.blocked || walk.autoReads >= AUTO_PAGE_READ_CEILING) return;',
     '      if (walk.blocked || walk.autoReads < 0) return;',
     {'bounded link paging (review round 1, B1) automatic reads stop at the ceiling; the button reads on'}),
]

# (name, file, anchor, replacement, the exact set of tests that must fail)
CONTROLS = [
    # The source list without limb (c): every visible source is listed.
    ('list every visible source', ROUTE,
     '  return visible.filter((source) => covered.has(source.id));',
     '  return visible.filter((source) => covered.has(source.id) || source.id.length > 0);',
     {L_LIST}),
    # The fan-out without limb (c) at selection: every visible knowledge
    # source is selected. An asserted source is still stopped by its own arm
    # evaluation before the dial, so PRIVATE stays dark; the board's in-process
    # source, which no selector in this suite covers, is consulted for both
    # Accounts, and the three tests that pin the consulted set go red.
    ('the search fan-out selector limb is withdrawn everywhere it is enforced (candidate admission and selection)', EXECUTOR,
     '    if (!visible.has(source.row.id) || !covered.has(source.row.id)) continue;\n'
     '    if (narrowing && !narrowing.has(source.row.id)) continue;\n\n'
     '    // ── LIMB (d)',
     '    if (!visible.has(source.row.id)) continue;\n'
     '    if (narrowing && !narrowing.has(source.row.id)) continue;\n\n'
     '    // ── LIMB (d)',
     {L_HOLDER, L_OUTSIDER, L_WITHDRAWN}),
    # The get route without the selector arm: a borrowed handle opens.
    ('drop the selector arm from the get route', ARMS,
     "    if (!covered.has(row.id)) {\n      const projectCovered =",
     "    if (!covered.has(row.id) && row.id.length < 0) {\n      const projectCovered =",
     {L_READ, L_WITHDRAWN}),
    # The page filters results on the client.
    ('filter results on the client', PAGE,
     'const renderResultCard = (h: KnowledgeHit, sourceId: string, label: string, gi: number, i: number, groupSize: number, canGraph: boolean) => {',
     'const renderResultCard = (h: KnowledgeHit, sourceId: string, label: string, gi: number, i: number, groupSize: number, canGraph: boolean) => { if ((h.score ?? 0) < 0.5) return null;',
     {P_ROWS, P_NONE, 'Combined vs By source results view (E1163) Combined view (default) interleaves hits strictly by per-source rank with source pills and group summaries'}),
    # The explain view drops the score row.
    ('drop the score from the explain view', MODEL,
     "  rows.push({\n    term: 'Score',",
     "  if (rows.length < 0) rows.push({\n    term: 'Score',",
     {P_EXPLAIN}),
    # The coverage lines forget an unavailable source.
    ('drop unavailable sources from the coverage lines', MODEL,
     "  for (const entry of coverage.unavailable) states.push(",
     "  for (const entry of coverage.unavailable.slice(coverage.unavailable.length)) states.push(",
     {P_PARTIAL}),
    # The reader's plain-text <pre> renders source bytes as markup. Since KV-1 it serves only the Raw view and a
    # binary window (whose text is the reader's own sentence), so only the test that opens Raw can see it.
    ("render the Raw view's source bytes as markup", READER,
     "<pre className={`knowledge-reader-text${decoded.binary ? ' knowledge-reader-text--binary' : ''}`}>{decodedText ?? decoded.text}</pre>",
     "<pre className={`knowledge-reader-text${decoded.binary ? ' knowledge-reader-text--binary' : ''}`} dangerouslySetInnerHTML={{ __html: decodedText ?? decoded.text }} />",
     {R_READS, 'the leading metadata block (KV-8) a window at offset 0: the block is split off, the body rendered after it, the properties under the facts'}),
    # -- THE RENDERED DEFAULT PATH (KV-1, card d1063d31) --
    # The renderer hands marked's output on without its last pass, the sanitiser.
    ('insert the rendered note without the sanitiser', RENDERER,
     '  return { html: sanitizeKnowledgeHtml(raw, readerHrefs), headings, diagrams, unresolvedLinks };',
     '  return { html: raw, headings, diagrams, unresolvedLinks };',
     {R_READS, M_MEDIA, *(M_INERT + payload for payload in RAW_HTML_PAYLOADS)}),
    # The sanitiser's attribute list lets event handlers through.
    ('let the sanitiser keep event handlers', RENDERER,
     "  'data-kn-diagram', 'data-kn-link',\n];",
     "  'data-kn-diagram', 'data-kn-link', 'onclick', 'onerror', 'onmouseover', 'onfocus', 'ontoggle',\n];",
     {R_READS, *(M_INERT + payload for payload in HANDLER_PAYLOADS)}),
    # The sanitiser's URL rule is dropped: DOMPurify alone keeps relative, tel: and ftp: links.
    ("drop the sanitiser's URL rule", RENDERER,
     "    if (target !== null && !rewritten && !ALLOWED_HREF.test(target.trim())) element.removeAttribute('href');\n",
     "    if (target !== null && !rewritten && !ALLOWED_HREF.test(target.trim()) && target.length < 0) element.removeAttribute('href');\n",
     {R_READS, M_URL_RULE}),
    # A drawn diagram is inlined into the note as SVG markup instead of shown as a data: image.
    ('inline a drawn diagram as markup', VIEW,
     '        placeholder.replaceChildren(image, details);',
     "        placeholder.innerHTML = atob(src.slice(src.indexOf(',') + 1));",
     {R_DIAGRAM}),
    # The frame's answer becomes an image source without the output pass.
    ("use the frame's answer without the output pass", CLIENT,
     '    const clean = sanitizeDiagramSvg(svg);',
     '    const clean = svg.length > 0 ? svg : sanitizeDiagramSvg(svg);',
     {F_READY}),
    # The dashboard accepts a diagram answer from any window and any origin.
    ('accept a diagram answer from any sender', PROTOCOL,
     "  if (!frameWindow || event.source !== frameWindow || event.origin !== 'null') return null;",
     '  if (!frameWindow) return null;',
     {F_SHAPE, F_READY}),
    # The frame draws for any window and any origin.
    ('accept a diagram request from any sender', PROTOCOL,
     '  if (event.source !== expected.parent || event.origin !== expected.origin) return null;',
     '  if (expected.parent === undefined) return null;',
     {F_FRAME_SHAPE, F_ENTRY}),
    # The full-page reader's Raw view renders source bytes as markup (review round 3, B1).
    ("render the full page's Raw view as markup", READ_PAGE,
     "            ) : view === 'raw' ? (\n              <pre className=\"knowledge-read-raw\">{text}</pre>",
     "            ) : view === 'raw' ? (\n              <pre className=\"knowledge-read-raw\" dangerouslySetInnerHTML={{ __html: text }} />",
     {P_RAW_PAGE, 'the leading metadata block (KV-8) the Raw view still shows the exact text, block and all'}),
    # While the renderer chunk loads, the page and the panel show the note through a fallback <pre>.
    ("render the full page's loading fallback as markup", READ_PAGE,
     '<Suspense fallback={<pre className="knowledge-read-raw">{text}</pre>}>',
     '<Suspense fallback={<pre className="knowledge-read-raw" dangerouslySetInnerHTML={{ __html: text }} />}>',
     {P_FALLBACK}),
    ("render the side panel's loading fallback as markup", READER,
     '<Suspense fallback={<pre className="knowledge-reader-text">{decodedText ?? decoded.text}</pre>}>',
     '<Suspense fallback={<pre className="knowledge-reader-text" dangerouslySetInnerHTML={{ __html: decodedText ?? decoded.text }} />}>',
     {R_FALLBACK}),
    # The renderer puts a code block's or a diagram's source into its markup without escaping it.
    ("put a code block's source in unescaped", RENDERER,
     '<code class="hljs">${highlighted ?? escapeHtml(source)}</code>',
     '<code class="hljs">${highlighted ?? source}</code>',
     {M_CODE}),
    ("put a diagram's source in unescaped", RENDERER,
     'const code = `<pre class="kn-code"><code>${escapeHtml(source)}</code></pre>`;',
     'const code = `<pre class="kn-code"><code>${source}</code></pre>`;',
     {M_DIAGRAM_TEXT}),
    # Links built from source data: the full-page link without its encoding, and a reference link for any id.
    ('build the full-page link without encoding', READ_LINKS,
     '  return `/knowledge/read?${new URLSearchParams({ s: sourceId, h: handle }).toString()}`;',
     '  return `/knowledge/read?s=${sourceId}&h=${handle}`;',
     {P_DEEP_LINK, R_FULL_PAGE, P_LINKS}),
    ('link a reference whose id is not a UUID', NOTES,
     '  if (!isSafeReferenceId(ref.id)) return null;\n',
     '  if (!isSafeReferenceId(ref.id) && ref.id.length < 0) return null;\n',
     {P_LINKS}),
    # -- THE SHARED FAILURE MAP, one control per class --
    # An access refusal (the v2 collapsed `refused`) shown as a generic failure.
    ('show an access refusal as a failure', MODEL,
     "  'refused', 'not_authorized', 'source_refused', 'FORBIDDEN',",
     "  'not_authorized', 'source_refused', 'FORBIDDEN',",
     {R_SAME, P_PAGE_ACCESS}),
    # An access refusal that names its cause.
    ('name the cause of an access refusal', MODEL,
     "    if (ACCESS_CODES.has(code)) return make('access', ACCESS_TEXT[surface], false);",
     "    if (ACCESS_CODES.has(code)) return make('access', `${ACCESS_TEXT[surface]} (${code})`, false);",
     {R_SAME, P_ACCESS}),
    # The round-1 defect: a source that is down told its access may have changed.
    ('show a transient code as the access sentence', MODEL,
     "    if (TRANSIENT_CODES.has(code)) return make('unavailable', UNAVAILABLE_TEXT[surface], true);",
     "    if (TRANSIENT_CODES.has(code)) return make('access', ACCESS_TEXT[surface], false);",
     {R_TRANSIENT, P_TRANSIENT, P_PAGE_TRANSIENT}),
    ('show an unreadable source answer as the access sentence', MODEL,
     "    if (INVALID_ANSWER_CODES.has(code)) return make('invalidAnswer', INVALID_ANSWER_TEXT, true);",
     "    if (INVALID_ANSWER_CODES.has(code)) return make('access', ACCESS_TEXT[surface], false);",
     {R_INVALID}),
    ('show a link that is no longer valid as the access sentence', MODEL,
     "    if (STALE_LINK_CODES.has(code)) return make('staleLink', STALE_LINK_TEXT, false);",
     "    if (STALE_LINK_CODES.has(code)) return make('access', ACCESS_TEXT[surface], false);",
     {R_STALE}),
    ('show changed content as the access sentence', MODEL,
     "    if (code === 'content_changed') return make('changed', CHANGED_TEXT, false);",
     "    if (code === 'content_changed') return make('access', ACCESS_TEXT[surface], false);",
     {R_CHANGED}),
    ("show the caller's own search input as the access sentence", MODEL,
     "    if (REQUEST_CODES.has(code)) return make('request', requestText(record), false);",
     "    if (REQUEST_CODES.has(code)) return make('access', ACCESS_TEXT[surface], false);",
     {P_REFUSED, P_AUDIT}),
    ('show an unknown code as the access sentence', MODEL,
     "  return make('failed', FAILED_TEXT, true);\n}",
     "  return make('access', ACCESS_TEXT[surface], false);\n}",
     {R_UNKNOWN, P_UNKNOWN, P_LIST_RETRY}),
    # The audit reference of a read refusal is a UUID; a search's is ka_.
    ('drop the UUID form of the audit reference', MODEL,
     '|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;',
     ')$/i;',
     {R_SAME, P_AUDIT}),
    ("drop a v1 answer's compartment from the reader", READER,
     '  const compartment = provenance?.compartment ?? content?.compartment;',
     '  const compartment = provenance?.compartment;',
     {R_V1}),
    ('open the properties panel by default', PROPERTIES,
     '    <details className="knowledge-properties" open={defaultOpen}>',
     '    <details className="knowledge-properties" open>',
     {'the leading metadata block (KV-8) a window at offset 0: the block is split off, the body rendered after it, the properties under the facts',
      'the leading metadata block (KV-8) no heading and no "On this page" entry comes from the block; its properties are listed under About this note'}),
]

# Review round 3c: every place the page, the side panel, the console results and the Notes explorer show
# note, source or answer text as React text. Each control renders that text as markup instead; each declares
# exactly the drill-suite tests its mutant reddened in three runs (the census and its measured table are in
# the round-3c evidence Report). Values that pass a pattern admitting no markup (failure audit references, a
# reference label shown only for a UUID) and the code's own literals (explain-view terms) have no control.
CENSUS_CONTROLS = [
    # p-toc: table of contents entries (decoded heading text)
    ('render the table of contents entries (decoded heading text) as markup', READ_PAGE,
     'hash: heading.id }} state={anchorState}>{cleanKnowledgeTitle(heading.text)}</Link>',
     'hash: heading.id }} state={anchorState}><span dangerouslySetInnerHTML={{ __html: String(cleanKnowledgeTitle(heading.text)) }} /></Link>',
     {'note and source text on the full page is shown as text (review round 3c) the table of contents shows markup-shaped headings as text'}),
    # p-title: page title h1 (decoded heading text)
    ('render the page title h1 (decoded heading text) as markup', READ_PAGE,
     '<h1>{title}</h1>',
     '<h1><span dangerouslySetInnerHTML={{ __html: String(title) }} /></h1>',
     {'note and source text on the full page is shown as text (review round 3c) the page title shows a markup-shaped heading as text, and so does the document title',
      'the leading metadata block (KV-8) hostile values are shown as text: never markup, never a link, never Markdown'}),
    # p-eyebrow: eyebrow source name
    ('render the eyebrow source name as markup', READ_PAGE,
     'Knowledge · {sourceName}</p>',
     'Knowledge · <span dangerouslySetInnerHTML={{ __html: String(sourceName) }} /></p>',
     {'a deep link loads the note through GET /knowledge-contents with the handle from the link, rendered, with a table of contents', 'note and source text on the full page is shown as text (review round 3c) the eyebrow shows the source name as text'}),
    # p-caption: quote caption source name
    ('render the quote caption source name as markup', READ_PAGE,
     'Quoted from {sourceName}. Reference',
     'Quoted from <span dangerouslySetInnerHTML={{ __html: String(sourceName) }} />. Reference',
     {'note and source text on the full page is shown as text (review round 3c) the caption shows the source name as text'}),
    # p-kind: fact: kind
    ('render the fact: kind as markup', READ_PAGE,
     '<dd>{provenance.contentKind}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(provenance.contentKind) }} /></dd>',
     {'note and source text on the full page is shown as text (review round 3c) the kind is shown as text'}),
    # p-category: fact: category
    ('render the fact: category as markup', READ_PAGE,
     '<dd>{provenance.category}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(provenance.category) }} /></dd>',
     {'note and source text on the full page is shown as text (review round 3c) the category is shown as text'}),
    # p-compartment: fact: compartment
    ('render the fact: compartment as markup', READ_PAGE,
     '<dd>{compartmentText(compartment)}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(compartmentText(compartment)) }} /></dd>',
     {'note and source text on the full page is shown as text (review round 3c) the compartment is shown as text'}),
    # p-size: fact: size
    ('render the fact: size as markup', READ_PAGE,
     '<dd>{first.totalBytes} bytes</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(first.totalBytes) }} /> bytes</dd>',
     {'note and source text on the full page is shown as text (review round 3c) the size is shown as text'}),
    # p-sha: fact: SHA-256
    ('render the fact: SHA-256 as markup', READ_PAGE,
     '<dd className="knowledge-read-digest">{first.sha256}</dd>',
     '<dd className="knowledge-read-digest"><span dangerouslySetInnerHTML={{ __html: String(first.sha256) }} /></dd>',
     {'note and source text on the full page is shown as text (review round 3c) the SHA-256 is shown as text'}),
    # p-audit: fact: audit reference
    ('render the fact: audit reference as markup', READ_PAGE,
     '<dd className="knowledge-read-digest">{first.auditRef}</dd>',
     '<dd className="knowledge-read-digest"><span dangerouslySetInnerHTML={{ __html: String(first.auditRef) }} /></dd>',
     {'note and source text on the full page is shown as text (review round 3c) the audit reference is shown as text'}),
    # p-failure: page refusal or failure text
    ('render the page refusal or failure text as markup', READ_PAGE,
     "<p>{doc.failure.kind === 'other' ? doc.failure.failure.text : doc.failure.text}</p>",
     "<p><span dangerouslySetInnerHTML={{ __html: String(doc.failure.kind === 'other' ? doc.failure.failure.text : doc.failure.text) }} /></p>",
     {'note and source text on the full page is shown as text (review round 3c) a failure the core words itself is shown as text'}),
    # p-more-failure: "Load the rest" failure text
    ('render the "Load the rest" failure text as markup', READ_PAGE,
     "The rest of the note could not be loaded. {doc.moreFailure.kind === 'other' ? doc.moreFailure.failure.text : doc.moreFailure.text}",
     "The rest of the note could not be loaded. <span dangerouslySetInnerHTML={{ __html: String(doc.moreFailure.kind === 'other' ? doc.moreFailure.failure.text : doc.moreFailure.text) }} />",
     {'note and source text on the full page is shown as text (review round 3c) a "Load the rest" failure the core words itself is shown as text'}),
    # p-node-title: links panel: note title
    ('render the links panel: note title as markup', READ_PAGE,
     'node.handle)}>{cleanKnowledgeTitle(node.title)}</Link>',
     'node.handle)}><span dangerouslySetInnerHTML={{ __html: String(cleanKnowledgeTitle(node.title)) }} /></Link>',
     {'note and source text on the full page is shown as text (review round 3c) a linked note title is shown as text'}),
    # p-node-meta: links panel: direction and compartment
    ('render the links panel: direction and compartment as markup', READ_PAGE,
     '<span className="knowledge-read-link-meta">{directionLabel(node)} · {compartmentText(node.compartment)}</span>',
     '<span className="knowledge-read-link-meta" dangerouslySetInnerHTML={{ __html: `${directionLabel(node)} · ${compartmentText(node.compartment)}` }} />',
     {'note and source text on the full page is shown as text (review round 3c) a linked note compartment is shown as text'}),
    # p-ref-link: links panel: reference shown as a link
    ('render the links panel: reference shown as a link as markup', READ_PAGE,
     '<Link to={to}>{referenceProvenanceText(ref)}</Link>',
     '<Link to={to}><span dangerouslySetInnerHTML={{ __html: String(referenceProvenanceText(ref)) }} /></Link>',
     {'note and source text on the full page is shown as text (review round 3c) a reference shown as a link has text only'}),
    # p-ref-text: links panel: reference shown as text
    ('render the links panel: reference shown as text as markup', READ_PAGE,
     '</Link> : referenceProvenanceText(ref)}</li>',
     '</Link> : <span dangerouslySetInnerHTML={{ __html: String(referenceProvenanceText(ref)) }} />}</li>',
     {'note and source text on the full page is shown as text (review round 3c) a reference shown as text has text only'}),
    # r-eyebrow: panel eyebrow source label
    ('render the panel eyebrow source label as markup', READER,
     'Knowledge · {activeItem.sourceLabel}</p>',
     'Knowledge · <span dangerouslySetInnerHTML={{ __html: String(activeItem.sourceLabel) }} /></p>',
     {'note and source text in the panel is shown as text (review round 3c) the eyebrow shows the source label as text'}),
    # r-title: panel title h2 (the item title)
    ('render the panel title h2 (the item title) as markup', READER,
     '<h2 id={headingId}>{displayTitle}</h2>',
     '<h2 id={headingId}><span dangerouslySetInnerHTML={{ __html: String(displayTitle) }} /></h2>',
     {'note and source text in the panel is shown as text (review round 3c) the title shows the item title as text'}),
    # r-failure: panel refusal or failure text
    ('render the panel refusal or failure text as markup', READER,
     '<p>{state.failure.text}</p>',
     '<p><span dangerouslySetInnerHTML={{ __html: String(state.failure.text) }} /></p>',
     {'note and source text in the panel is shown as text (review round 3c) a failure the core words itself is shown as text'}),
    # r-caption: panel quote caption source label
    ('render the panel quote caption source label as markup', READER,
     'Quoted from {activeItem.sourceLabel}. Reference',
     'Quoted from <span dangerouslySetInnerHTML={{ __html: String(activeItem.sourceLabel) }} />. Reference',
     {'the reader opens a result through the governed get route the title opens the shared side panel with the sealed handle; Escape closes it and focus returns to the title', 'note and source text in the panel is shown as text (review round 3c) the caption shows the source label as text'}),
    # r-partial: panel partial-read reasons
    ('render the panel partial-read reasons as markup', READER,
     "Partial read: {content.retrieval.reasons.join(', ')}</p>",
     "Partial read: <span dangerouslySetInnerHTML={{ __html: String(content.retrieval.reasons.join(', ')) }} /></p>",
     {'note and source text in the panel is shown as text (review round 3c) the partial-read line shows its reasons as text', 'reading a byte window that is not UTF-8 is said to be binary; a partial read is named'}),
    # r-compartment: panel fact: compartment
    ('render the panel fact: compartment as markup', READER,
     '<dd>{compartmentText(compartment)}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(compartmentText(compartment)) }} /></dd>',
     {'note and source text in the panel is shown as text (review round 3c) the compartment is shown as text'}),
    # r-kind: panel fact: content kind
    ('render the panel fact: content kind as markup', READER,
     '<dd>{provenance.contentKind}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(provenance.contentKind) }} /></dd>',
     {'note and source text in the panel is shown as text (review round 3c) the content kind is shown as text'}),
    # r-category: panel fact: category
    ('render the panel fact: category as markup', READER,
     '<dd>{provenance.category}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(provenance.category) }} /></dd>',
     {'note and source text in the panel is shown as text (review round 3c) the category is shown as text'}),
    # r-sha: panel fact: SHA-256
    ('render the panel fact: SHA-256 as markup', READER,
     '<dd className="knowledge-reader-digest">{content.sha256}</dd>',
     '<dd className="knowledge-reader-digest"><span dangerouslySetInnerHTML={{ __html: String(content.sha256) }} /></dd>',
     {'note and source text in the panel is shown as text (review round 3c) the SHA-256 is shown as text'}),
    # r-window: panel fact: byte window
    ('render the panel fact: byte window as markup', READER,
     "<dd>From byte {content.offset ?? 0}{content.totalBytes !== undefined ? ` of ${content.totalBytes}` : ''}</dd>",
     "<dd dangerouslySetInnerHTML={{ __html: `From byte ${content.offset ?? 0}${content.totalBytes !== undefined ? ` of ${content.totalBytes}` : ''}` }} />",
     {'note and source text in the panel is shown as text (review round 3c) the byte window is shown as text'}),
    # r-audit: panel fact: audit reference
    ('render the panel fact: audit reference as markup', READER,
     '<dd className="knowledge-reader-digest">{content.auditRef}</dd>',
     '<dd className="knowledge-reader-digest"><span dangerouslySetInnerHTML={{ __html: String(content.auditRef) }} /></dd>',
     {'note and source text in the panel is shown as text (review round 3c) the audit reference is shown as text'}),
    # r-why-term: panel "why this matched" term
    ('render the panel "why this matched" term as markup', READER,
     '<dt>{row.term}</dt>',
     '<dt><span dangerouslySetInnerHTML={{ __html: String(row.term) }} /></dt>',
     {'note and source text in the panel is shown as text (review round 3c) a why-this-matched term is shown as text'}),
    # r-why-detail: panel "why this matched" detail
    ('render the panel "why this matched" detail as markup', READER,
     '<dd>{row.detail}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(row.detail) }} /></dd>',
     {'note and source text in the panel is shown as text (review round 3c) a why-this-matched detail is shown as text'}),
    # c-chip-name: sources chip: source name
    ('render the sources chip: source name as markup', PAGE,
     'aria-describedby={`knowledge-source-${s.id}`}/>{s.name}</label>',
     'aria-describedby={`knowledge-source-${s.id}`}/><span dangerouslySetInnerHTML={{ __html: String(s.name) }} /></label>',
     {'source and answer text in the console is shown as text (review round 3c) a source name in the sources chip is shown as text'}),
    # c-chip-compartments: sources chip: declared compartments
    ('render the sources chip: declared compartments as markup', PAGE,
     'id={`knowledge-source-${s.id}`}>{sourceCompartmentsText(s)}</span>',
     'id={`knowledge-source-${s.id}`}><span dangerouslySetInnerHTML={{ __html: String(sourceCompartmentsText(s)) }} /></span>',
     {'source and answer text in the console is shown as text (review round 3c) declared compartments in the sources chip are shown as text'}),
    # c-vocab: categories chip: category names
    ('render the categories chip: category names as markup', PAGE,
     'onChange={()=>setCategories(toggle(categories,c))}/>{c}</label>',
     'onChange={()=>setCategories(toggle(categories,c))}/><span dangerouslySetInnerHTML={{ __html: String(c) }} /></label>',
     {'source and answer text in the console is shown as text (review round 3c) a category in the categories chip is shown as text'}),
    # c-disclosure: "Searching ..." source names
    ('render the "Searching ..." source names as markup', PAGE,
     "<span>{boardSearch?'Original search sources:':'Searching'} {sources.filter(s=>allSources||selected.includes(s.id)).map(s=>s.name).join(', ')||'none'}</span>",
     "<span dangerouslySetInnerHTML={{ __html: `${boardSearch?'Original search sources:':'Searching'} ${sources.filter(s=>allSources||selected.includes(s.id)).map(s=>s.name).join(', ')||'none'}` }} />",
     {'source and answer text in the console is shown as text (review round 3c) the searched sources are named as text'}),
    # c-error: search error text
    ('render the search error text as markup', PAGE,
     '<div role="alert" className="knowledge-error"><p>{error}</p>',
     '<div role="alert" className="knowledge-error"><p><span dangerouslySetInnerHTML={{ __html: String(error) }} /></p>',
     {'source and answer text in the console is shown as text (review round 3c) a search failure the core words itself is shown as text'}),
    # c-states: coverage lines (source names, reasons)
    ('render the coverage lines (source names, reasons) as markup', PAGE,
     '<li key={s.kind+s.id}>{s.text}</li>',
     '<li key={s.kind+s.id}><span dangerouslySetInnerHTML={{ __html: String(s.text) }} /></li>',
     {'source and answer text in the console is shown as text (review round 3c) a coverage line names its source as text'}),
    # c-audit: search audit reference
    ('render the search audit reference as markup', PAGE,
     '<small>Audit reference: {answer?.auditRef}</small>',
     '<small>Audit reference: <span dangerouslySetInnerHTML={{ __html: String(answer?.auditRef) }} /></small>',
     {'source and answer text in the console is shown as text (review round 3c) the search audit reference is shown as text'}),
    # c-group: result group heading (source name)
    ('render the result group heading (source name) as markup', PAGE,
     '<h2 id={`knowledge-group-${gi}`}>{label}</h2>',
     '<h2 id={`knowledge-group-${gi}`}><span dangerouslySetInnerHTML={{ __html: String(label) }} /></h2>',
     {'source and answer text in the console is shown as text (review round 3c) a result group heading names its source as text'}),
    # c-tags: result tags (kind, category, compartment)
    ('render the result tags (kind, category, compartment) as markup', PAGE,
     '<div className="knowledge-tags">{h.contentKind}{h.category?\' · \'+h.category:\'\'} · {compartmentText(h.compartment)}</div>',
     '<div className="knowledge-tags" dangerouslySetInnerHTML={{ __html: `${h.contentKind}${h.category?\' · \'+h.category:\'\'} · ${compartmentText(h.compartment)}` }} />',
     {'source and answer text in the console is shown as text (review round 3c) a result tag line is shown as text'}),
    # c-title: result title
    ('render the result title as markup', PAGE,
     'derivedSnippet:hitSnippet}:{})})}>{hitTitle}</button>',
     'derivedSnippet:hitSnippet}:{})})}><span dangerouslySetInnerHTML={{ __html: String(hitTitle) }} /></button>',
     {'source and answer text in the console is shown as text (review round 3c) a result title is shown as text'}),
    # c-snippet: result snippet
    ('render the result snippet as markup', PAGE,
     '{hitSnippet&&<blockquote className="knowledge-snippet">{hitSnippet}</blockquote>}',
     '{hitSnippet&&<blockquote className="knowledge-snippet"><span dangerouslySetInnerHTML={{ __html: String(hitSnippet) }} /></blockquote>}',
     {'source and answer text in the console is shown as text (review round 3c) a result snippet is shown as text'}),
    # c-label: result source label
    ('render the result source label as markup', PAGE,
     '<span>Source: {label}</span>',
     '<span>Source: <span dangerouslySetInnerHTML={{ __html: String(label) }} /></span>',
     {'source and answer text in the console is shown as text (review round 3c) a result source label is shown as text'}),
    # c-explain-detail: explain view detail
    ('render the explain view detail as markup', PAGE,
     '<dd>{row.detail}</dd>',
     '<dd><span dangerouslySetInnerHTML={{ __html: String(row.detail) }} /></dd>',
     {'source and answer text in the console is shown as text (review round 3c) the explain view details are shown as text'}),
    # n-card-tags: neighbour card tags (type, category, compartment)
    ('render the neighbour card tags (type, category, compartment) as markup', NOTES_VIEW,
     '        {noteTypeBadge(node.category)} · {node.category} · {compartmentText(node.compartment)} · Depth {node.depth} · {directionLabel(node)}\n',
     '        <span dangerouslySetInnerHTML={{ __html: `${noteTypeBadge(node.category)} · ${node.category} · ${compartmentText(node.compartment)} · Depth ${node.depth} · ${directionLabel(node)}` }} />\n',
     {'note text in the Notes explorer is shown as text (review round 3c) a neighbour tag line is shown as text'}),
    # n-card-title: neighbour card title
    ('render the neighbour card title as markup', NOTES_VIEW,
     '          {nodeTitle}\n        </button>',
     '          <span dangerouslySetInnerHTML={{ __html: String(nodeTitle) }} />\n        </button>',
     {'note text in the Notes explorer is shown as text (review round 3c) a neighbour title is shown as text'}),
    # n-card-source: neighbour card source name
    ('render the neighbour card source name as markup', NOTES_VIEW,
     '<span>Source: {sourceName}</span>',
     '<span>Source: <span dangerouslySetInnerHTML={{ __html: String(sourceName) }} /></span>',
     {'note text in the Notes explorer is shown as text (review round 3c) a neighbour source name is shown as text'}),
    # n-list-failure: note list failure text
    ('render the note list failure text as markup', NOTES_VIEW,
     '<p>{failureMessage(listState.failure)}</p>',
     '<p><span dangerouslySetInnerHTML={{ __html: String(failureMessage(listState.failure)) }} /></p>',
     {'note text in the Notes explorer is shown as text (review round 3c) a note list failure the core words itself is shown as text'}),
    # n-hit-tags: note list tags (type, category, compartment)
    ('render the note list tags (type, category, compartment) as markup', NOTES_VIEW,
     "                            {noteTypeBadge(hit.category)}\n                            {hit.category ? ` · ${hit.category}` : ''} · {compartmentText(hit.compartment)}\n",
     "                            <span dangerouslySetInnerHTML={{ __html: `${noteTypeBadge(hit.category)}${hit.category ? ` · ${hit.category}` : ''} · ${compartmentText(hit.compartment)}` }} />\n",
     {'note text in the Notes explorer is shown as text (review round 3c) a listed note tag line is shown as text'}),
    # n-hit-title: note list title
    ('render the note list title as markup', NOTES_VIEW,
     '                              {hitTitle}\n',
     '                              <span dangerouslySetInnerHTML={{ __html: String(hitTitle) }} />\n',
     {'note text in the Notes explorer is shown as text (review round 3c) a listed note snippet is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a neighbour tag line is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a neighbour source name is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a listed note source name is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a reference provenance is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a neighbour title is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a next-page failure the core words itself is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) the start note source name is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) the start note tag line is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a listed note title is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) the start note title is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a reference citation is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) the walk trail shows note titles as text', 'note text in the Notes explorer is shown as text (review round 3c) a reference whose id is not a UUID is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a links failure the core words itself is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a listed note tag line is shown as text'}),
    # n-hit-snippet: note list snippet
    ('render the note list snippet as markup', NOTES_VIEW,
     '<p className="knowledge-notes-snippet">{hitSnippet}</p>',
     '<p className="knowledge-notes-snippet"><span dangerouslySetInnerHTML={{ __html: String(hitSnippet) }} /></p>',
     {'note text in the Notes explorer is shown as text (review round 3c) a listed note snippet is shown as text'}),
    # n-hit-source: note list source name
    ('render the note list source name as markup', NOTES_VIEW,
     '<span>Source: {label} · Rank {index + 1}</span>',
     '<span dangerouslySetInnerHTML={{ __html: `Source: ${label} · Rank ${index + 1}` }} />',
     {'note text in the Notes explorer is shown as text (review round 3c) a listed note source name is shown as text'}),
    # n-trail: walk trail titles
    ('render the walk trail titles as markup', NOTES_VIEW,
     '{index === 0 ? `Walked: ${stepTitle}` : `→ ${stepTitle}`}',
     '<span dangerouslySetInnerHTML={{ __html: String(index === 0 ? `Walked: ${stepTitle}` : `→ ${stepTitle}`) }} />',
     {'note text in the Notes explorer is shown as text (review round 3c) the walk trail shows note titles as text'}),
    # n-nb-failure: neighbourhood failure text
    ('render the neighbourhood failure text as markup', NOTES_VIEW,
     '<p>{neighbourhoodState.failure.text}</p>',
     '<p><span dangerouslySetInnerHTML={{ __html: String(neighbourhoodState.failure.text) }} /></p>',
     {'note text in the Notes explorer is shown as text (review round 3c) a links failure the core words itself is shown as text'}),
    # n-start-tags: start note tags
    ('render the start note tags as markup', NOTES_VIEW,
     'Start note · {noteTypeBadge(currentNeighbourhood.start.category)} · {currentNeighbourhood.start.category} · {compartmentText(currentNeighbourhood.start.compartment)}',
     '<span dangerouslySetInnerHTML={{ __html: `Start note · ${noteTypeBadge(currentNeighbourhood.start.category)} · ${currentNeighbourhood.start.category} · ${compartmentText(currentNeighbourhood.start.compartment)}` }} />',
     {'note text in the Notes explorer is shown as text (review round 3c) the start note tag line is shown as text'}),
    # n-start-title: start note title
    ('render the start note title as markup', NOTES_VIEW,
     '                  {cleanKnowledgeTitle(currentNeighbourhood.start.title)}\n',
     '                  <span dangerouslySetInnerHTML={{ __html: String(cleanKnowledgeTitle(currentNeighbourhood.start.title)) }} />\n',
     {'note text in the Notes explorer is shown as text (review round 3c) the start note title is shown as text'}),
    # n-start-meta: start note source and audit reference
    ('render the start note source and audit reference as markup', NOTES_VIEW,
     "                Source: {sourceLabel(currentNeighbourhood.sourceId)}\n                {currentNeighbourhood.auditRef ? ` · Audit reference: ${currentNeighbourhood.auditRef}` : ''}\n",
     "                <span dangerouslySetInnerHTML={{ __html: `Source: ${sourceLabel(currentNeighbourhood.sourceId)}${currentNeighbourhood.auditRef ? ` · Audit reference: ${currentNeighbourhood.auditRef}` : ''}` }} />\n",
     {'note text in the Notes explorer is shown as text (review round 3c) the start note source name is shown as text'}),
    # n-more-failure: "Load next page" failure text
    ('render the "Load next page" failure text as markup', NOTES_VIEW,
     '<p>{failureMessage(neighbourhoodState.moreFailure)}</p>',
     '<p><span dangerouslySetInnerHTML={{ __html: String(failureMessage(neighbourhoodState.moreFailure)) }} /></p>',
     {'note text in the Notes explorer is shown as text (review round 3c) a next-page failure the core words itself is shown as text'}),
    # n-ref-text: reference label shown as text
    ('render the reference label shown as text as markup', NOTES_VIEW,
     ': <span>{label}</span>}',
     ': <span dangerouslySetInnerHTML={{ __html: String(label) }} />}',
     {'note text in the Notes explorer is shown as text (review round 3c) a reference whose id is not a UUID is shown as text'}),
    # n-ref-prov: reference provenance
    ('render the reference provenance as markup', NOTES_VIEW,
     '<span>{referenceProvenanceText(ref)}</span>',
     '<span dangerouslySetInnerHTML={{ __html: String(referenceProvenanceText(ref)) }} />',
     {'note text in the Notes explorer is shown as text (review round 3c) a reference whose id is not a UUID is shown as text', 'note text in the Notes explorer is shown as text (review round 3c) a reference provenance is shown as text'}),
    # n-ref-cite: reference citation
    ('render the reference citation as markup', NOTES_VIEW,
     '<code className="knowledge-notes-code">{referenceCitation(ref)}</code>',
     '<code className="knowledge-notes-code"><span dangerouslySetInnerHTML={{ __html: String(referenceCitation(ref)) }} /></code>',
     {'note text in the Notes explorer is shown as text (review round 3c) a reference citation is shown as text'}),
] + S2_CONTROLS

# The failure-map controls also redden the new round-3c tests whose failure text the core words itself (measured).
EXTRA_REDS = {
    "link a reference whose id is not a UUID": [
        "bounded neighbourhood navigation, links, backlinks and references validates reference IDs against path traversal and renders non-UUID reference IDs as plain text instead of Router links"
    ],
    "show an access refusal as a failure": [
        "no-disclosure and refusal classification on neighbourhood reads an unreadable note, an absent note and a source refusal produce the exact same concealed sentence with no Retry and no count"
    ],
    "name the cause of an access refusal": [
        "no-disclosure and refusal classification on neighbourhood reads an unreadable note, an absent note and a source refusal produce the exact same concealed sentence with no Retry and no count"
    ],
    "show a transient code as the access sentence": [
        "no-disclosure and refusal classification on neighbourhood reads a transiently unavailable source offers Retry on the neighbourhood read"
    ],
    "drop the UUID form of the audit reference": [
        "no-disclosure and refusal classification on neighbourhood reads an unreadable note, an absent note and a source refusal produce the exact same concealed sentence with no Retry and no count"
    ]
}
# Link browsing (card dc72ced5): the new S2 tests these existing controls also redden (measured on the candidate).
S2_EXTRA_REDS = {
    'insert the rendered note without the sanitiser': ['link browsing: the wikilink rewrite (S2) the rewrite runs before the sanitiser: a note cannot write its own reader link or mark an anchor as released'], "drop the sanitiser's URL rule": ['link browsing: the wikilink rewrite (S2) the rewrite runs before the sanitiser: a note cannot write its own reader link or mark an anchor as released'],
    'build the full-page link without encoding': ['link browsing (S2) a map of content the get refuses: the links read is asked once for the same handle, and its titles are the page', 'link browsing (S2) back and forward walk three hops, each a history entry, with the trail of the hops behind', 'link browsing (S2) wikilinks a links page released become reader links before the sanitiser; the rest is grey; a javascript: raw stays dead'],
    'show an access refusal as a failure': ['link browsing (S2) a map of content the get refuses: the links read is asked once for the same handle, and its titles are the page', 'link browsing (S2) a refused get on a source without the links read asks no links read; a retired key or an outage never does', 'link browsing (S2) a refused get whose links read also refuses shows the one refusal, after one links read', 'note and source text on the full page is shown as text (review round 3c) a map of content entry title is shown as text', 'note and source text on the full page is shown as text (review round 3c) the map of content eyebrow shows the source name as text', 'link browsing before the link index is present (not_available_yet) a map of content the get refuses, whose links read answers not_available_yet, is the normal refusal'],
    'show a transient code as the access sentence': ['link browsing (S2) a refused get on a source without the links read asks no links read; a retired key or an outage never does']}
for _name, _tests in S2_EXTRA_REDS.items():
    EXTRA_REDS[_name] = EXTRA_REDS.get(_name, []) + _tests
# Notes and map-of-content Browse (card 864da0f4, knowledge views design v5 section 12, slice S4): every place Browse
# shows source or core text, the link index state, and the paging guards (the reader's rule from KV-6). Each declares
# exactly the drill-suite tests its mutant reddened (measured on the candidate).
B_TEXT = 'source text in Browse is shown as text '
B_PAGING = 'bounded Browse paging '
B_MOC = 'a map of content opened from Browse (v6 item d) '
B_REFUSAL = 'Browse (S4) an access refusal is the one concealed sentence; an outage offers Retry, which reads again'
# The Browse tests these existing failure-map controls also redden (measured on the candidate).
S4_EXTRA_REDS = {
    'show an access refusal as a failure': [
        B_REFUSAL,
        B_MOC + 'the get refuses, one links read answers: the reader shows the entries you can read and nothing else of the note',
        B_MOC + 'when the links read answers not_available_yet the page is the normal refusal, never an empty map'],
    'name the cause of an access refusal': [B_REFUSAL],
    'show a transient code as the access sentence': [B_REFUSAL],
    'show the link index update as links unavailable': [
        'Browse (S4) a source whose link index is not updated yet shows the link index state, never an empty list or an error'],
}
for _name, _tests in S4_EXTRA_REDS.items():
    EXTRA_REDS[_name] = EXTRA_REDS.get(_name, []) + _tests
# KV-MOC-UX (f8726834): the map-of-content fallback opens on a classified access
# refusal, and its refusal case asserts the concealed sentence and the audit
# reference; the reader header shows the unescaped title as text. Each test below
# failed at that property under the named control (discovery pass, 21 Nov).
MOC_UX = 'governed Topic Map (MOC) fallback and Quick-Peek navigation stack (KV-MOC-UX) '
MOC_REFUSAL = MOC_UX + 'preserves exact refusal alert and auditRef with zero leakage on genuine non-MOC refusals or non-links sources'
MOC_UX_EXTRA_REDS = {
    'show an access refusal as a failure': [
        'escaped Unicode titles (KV-MOC-UX) unescapes \\u2014 in page title, table of contents, trail, outgoing links, backlinks and MOC entries',
        MOC_UX + 'Quick-Peek navigation stack opens linked notes in place with "← Back to map" and resets cleanly when item.handle prop changes',
        MOC_UX + 'checks any authorized source for outgoing links when sourceId is absent, and populates Open full page from links page sourceId',
        MOC_REFUSAL,
        MOC_UX + 'renders Map of Content on refused get when source declares outgoing links, supports More outgoing links pagination, and keeps Open full page',
        MOC_UX + 'renders hostile markup in Map of Content entries strictly as inert text'],
    'name the cause of an access refusal': [MOC_REFUSAL],
    'drop the UUID form of the audit reference': [MOC_REFUSAL],
    'render the panel title h2 (the item title) as markup': [
        'unescapeKnowledgeTitle and reader title unescaping (KV-MOC-UX) KnowledgeReader header unescapes \\u2014 in displayed titles as plain text'],
}
for _name, _tests in MOC_UX_EXTRA_REDS.items():
    EXTRA_REDS[_name] = EXTRA_REDS.get(_name, []) + _tests
# Tests added after these controls that their mutants also redden, each at the property the control withdraws
# (measured on 1.0.0-beta.228, full-tier drills run 9890):
# - 43ebf02f (ATT-B3) and 240d1d3b (V-23) hold what the sanitiser alone removes: a forged resolve button, a form
#   and its controls. Without the sanitiser both survive into the note.
# - d314936a (a0a83e3e) SOURCE_CATEGORY_NOT_DECLARED in the reader shows its UUID audit reference; without the
#   UUID form the reference is not shown. On the full page that refusal is not an access refusal, so it asks no
#   links read; the mutant that asks on any refused get asks it.
LATER_EXTRA_REDS = {
    'insert the rendered note without the sanitiser': [
        'link browsing: the wikilink rewrite (S2) renders sha256:<hex> document links as resolve buttons and strips invalid button markup',
        'sanitisation (no script execution, no javascript: links) V-23: drops form, action, non-checkbox controls, dialog, and style attributes'],
    'drop the UUID form of the audit reference': [
        'refusals and failures SOURCE_CATEGORY_NOT_DECLARED shows the category and descriptor version without Retry or the protocol error text'],
    'ask the links read on any refused get': [
        'the page refusal comes only from the get read SOURCE_CATEGORY_NOT_DECLARED shows the undeclared category and descriptor version plainly without Retry'],
}
for _name, _tests in LATER_EXTRA_REDS.items():
    EXTRA_REDS[_name] = EXTRA_REDS.get(_name, []) + _tests
S4_CONTROLS = [
    ('render a Browse note title as markup', BROWSE,
     'to={knowledgeReadPath(activeId, note.handle)} state={linkState}>{noteTitle}</Link>',
     'to={knowledgeReadPath(activeId, note.handle)} state={linkState}><span dangerouslySetInnerHTML={{ __html: String(noteTitle) }} /></Link>',
     {B_TEXT + 'a note title is shown as text', 'untrusted sentinel unwrapping in Browse (E1137) unwraps untrusted sentinels in browse titles without HTML injection'}),
    ('render a Browse note category and compartment as markup', BROWSE,
     '<span className="knowledge-browse-meta">{note.category} · {compartmentLabel(note.compartment)}</span>',
     '<span className="knowledge-browse-meta" dangerouslySetInnerHTML={{ __html: `${note.category} · ${compartmentLabel(note.compartment)}` }} />',
     {B_TEXT + 'a note compartment label is shown as text', B_TEXT + 'a note category is shown as text'}),
    ('render a Browse note snippet as markup', BROWSE,
     '<p className="knowledge-browse-snippet">{noteSnippet}</p>',
     '<p className="knowledge-browse-snippet" dangerouslySetInnerHTML={{ __html: String(noteSnippet) }} />',
     {B_TEXT + 'a note snippet is shown as text'}),
    ('render the Browse source names as markup', BROWSE,
     '<option key={entry.id} value={entry.id}>{entry.name}</option>',
     '<option key={entry.id} value={entry.id} dangerouslySetInnerHTML={{ __html: String(entry.name) }} />',
     {B_TEXT + 'a source name and a declared area are shown as text'}),
    ("render Browse's failure words as markup", BROWSE,
     '          <p>{failureMessage(state.failure)}</p>',
     '          <p dangerouslySetInnerHTML={{ __html: `${failureMessage(state.failure)}<b>${state.failure.text}</b>` }} />',
     {B_TEXT + "the core's own failure words are shown as text"}),
    ('show the link index update in Browse as a failure', BROWSE,
     "      else setState(result.failure.text === LINK_INDEX_PENDING_TEXT ? { status: 'notYet' } : { status: 'failed', failure: result.failure });",
     "      else setState({ status: 'failed', failure: result.failure });",
     {'Browse (S4) a source whose link index is not updated yet shows the link index state, never an empty list or an error'}),
    ('re-arm the automatic Browse read after a failure', BROWSE,
     '        walk.blocked = true;\n        setState({ ...current, loadingMore: false, moreFailed: true });',
     '        setState({ ...current, loadingMore: false });',
     {B_PAGING + 'a failing next page is read automatically exactly once; the pages already read stay; the button retries',
      B_PAGING + 'a protocol error on page 2 keeps page 1 and says the rest could not be read'}),
    ('read on past a cursor the Browse walk has already seen', BROWSE,
     '      if (result.page.truncated && (!next || walk.seen.has(next))) {',
     '      if (result.page.truncated && !next) {',
     {B_PAGING + 'a cursor already seen earlier in the walk stops it too',
      B_PAGING + 'a source that gives the same cursor again stops the walk: no loop, no button'}),
    ('no ceiling on automatic Browse reads', BROWSE,
     '      if (walk.blocked || walk.autoReads >= BROWSE_AUTO_PAGE_CEILING) return;',
     '      if (walk.blocked || walk.autoReads < 0) return;',
     {B_PAGING + 'endless cursors: automatic reads stop at the ceiling; the button reads on, one page per click'}),
    ('two Browse reads in flight at once', BROWSE,
     "    if (state.status !== 'ready' || !state.page.truncated || !state.page.after || state.loadingMore || walk.inFlight) return;",
     "    if (state.status !== 'ready' || !state.page.truncated || !state.page.after || state.loadingMore) return;",
     # Every paging test whose end comes into view twice per page (the stand-in observer) reads twice without it.
     {B_PAGING + 'one read in flight: an end in view while the next page is read makes no second read',
      B_PAGING + 'a failing next page is read automatically exactly once; the pages already read stay; the button retries',
      B_PAGING + 'a protocol error on page 2 keeps page 1 and says the rest could not be read',
      B_PAGING + 'a source that gives the same cursor again stops the walk: no loop, no button',
      B_PAGING + 'a cursor already seen earlier in the walk stops it too',
      B_PAGING + 'an honest list of 2 pages is read in exactly that many reads',
      B_PAGING + 'an honest list of 3 pages is read in exactly that many reads',
      B_PAGING + 'endless cursors: automatic reads stop at the ceiling; the button reads on, one page per click'}),
    ('Browse resolves no list order: ask "updated"', BROWSE_MODEL,
     "  { value: 'path', label: 'Path' },\n];",
     "  { value: 'path', label: 'Path' },\n  { value: 'updated' as unknown as BrowseOrder, label: 'Updated' },\n];",
     {'Browse (S4) the show, area and order choices ask exactly that list; the order is title or path, never updated'}),
]
# A rule enforced at more than one site: the further sites the control also
# withdraws, (file, anchor, replacement) each, so the control withdraws the
# rule EVERYWHERE it is enforced. Card bb88d00b moved limb (c) of the search
# fan-out into the candidate admission, before the cap; the executor still
# asks it again over what the admission returns. Its V-85 round (e064c5db) also
# put the selector conjunct into the candidate query itself, before the scan
# bound, so a source no selector (or Project) covers is never a candidate row;
# the SQL arm is kept and OR-ed with TRUE, so the parameter numbering holds.
ALSO_ENFORCED = {
    'the search fan-out selector limb is withdrawn everywhere it is enforced (candidate admission and selection)': [
        (ADMISSION,
         '  return capable.filter((row) => visible.has(row.id) && covered.has(row.id));',
         '  return capable.filter((row) => visible.has(row.id));'),
        (ADMISSION,
         '          ${selectorSql}\n          OR (',
         '          (${selectorSql} OR TRUE)\n          OR ('),
    ],
}
# (name, [(file, anchor, replacement), ...], the exact set of tests that must fail)
CONTROLS = [(name, [(path, anchor, replacement), *ALSO_ENFORCED.get(name, ())],
             set(must) | set(EXTRA_REDS.get(name, ())))
            for (name, path, anchor, replacement, must) in CONTROLS + CENSUS_CONTROLS + S4_CONTROLS]
_NAMES = [control[0] for control in CONTROLS]
if len(set(_NAMES)) != len(_NAMES) or not set(EXTRA_REDS) <= set(_NAMES) or not set(ALSO_ENFORCED) <= set(_NAMES):
    raise SystemExit('every control has its own name, and every extra red and further site names a control')

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')
NOT_MEASURED = (
    ('a hook or test outlived its budget', r'Exceeded timeout|Test timed out|Hook timed out'),
    ('a frontend module did not load', r'Failed to load url|Failed to resolve import|Transform failed'),
    ('the source did not compile', r'TS\d{4}'),
    ('a syntax error', r'SyntaxError'),
    ('the suite did not load', r'Test suite failed to run'),
    ('the database was unreachable', r'ECONNREFUSED'),
)
SUITE_RUN_TIMEOUT_SECONDS = 1200
INCONCLUSIVE_EXIT = 3


def once(text, anchor, replacement):
    count = text.count(anchor)
    if count != 1:
        raise SystemExit(f'anchor matched {count} times, expected 1: {anchor[:100]!r}')
    return text.replace(anchor, replacement, 1)


def fingerprints(tree):
    found = {}
    for path in tree.rglob('*'):
        relative = path.relative_to(tree)
        if path.is_file() and not any(part in IGNORED for part in relative.parts) and not path.name.endswith('.log'):
            found[str(relative)] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def require_disposable_database():
    url = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and re.search('test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise SystemExit('RELAYHALL_TEST_DB_URL must name a disposable local test database')


FRESH_DATABASE_JS = r"""
const { Client } = require(process.argv[1]);
const [url, statements] = [new URL(process.argv[2]), JSON.parse(process.argv[3])];
url.pathname = '/postgres';
(async () => {
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try { for (const statement of statements) await client.query(statement); } finally { await client.end(); }
})().catch((error) => { console.error(String(error && error.message)); process.exit(1); });
"""


def database_names():
    name = unquote(urlparse(os.environ['RELAYHALL_TEST_DB_URL']).path.lstrip('/'))
    if not re.fullmatch(r'[a-z0-9_]+', name):
        raise SystemExit('the test database name must be lower-case letters, digits and underscores')
    return name, f'{name}_kcdrill_template', f'{name}_kcdrill_original'


def database_statements(statements):
    """Run maintenance statements against the server of RELAYHALL_TEST_DB_URL (never through a shell)."""
    pg = str(ROOT / 'backend/node_modules/pg')
    result = subprocess.run(['node', '-e', FRESH_DATABASE_JS, pg, os.environ['RELAYHALL_TEST_DB_URL'], json.dumps(statements)],
                            capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        raise SystemExit(f'database maintenance failed: {result.stderr.strip()[:300]}')


def migrate_fresh(database):
    """Load the base schema and run every migration into `database`, through the
    repository's own scripts, with the server and credentials of RELAYHALL_TEST_DB_URL."""
    url = urlparse(os.environ['RELAYHALL_TEST_DB_URL'])
    env = {**os.environ, 'DB_HOST': url.hostname or '', 'DB_PORT': str(url.port or 5432), 'DB_NAME': database,
           'DB_USER': unquote(url.username or ''), 'DB_PASSWORD': unquote(url.password or '')}
    for command in (['node', 'scripts/load-base-schema.js'], ['npm', 'run', '-s', 'migrate']):
        result = subprocess.run(command, cwd=ROOT / 'backend', env=env, capture_output=True, text=True, timeout=900)
        if result.returncode != 0:
            raise SystemExit(f'migrating the fresh template failed at {command[-1]}: {result.stderr.strip()[-300:]}')


def fresh_database():
    name, template, _ = database_names()
    database_statements([f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)', f'CREATE DATABASE "{name}" TEMPLATE "{template}"'])


def run_runner(name, command, cwd, report, log_path, env=None):
    timed_out = False
    with log_path.open('w') as log:
        try:
            code = subprocess.run(command, cwd=cwd, stdout=log, stderr=subprocess.STDOUT, env=env,
                                  timeout=SUITE_RUN_TIMEOUT_SECONDS).returncode
        except subprocess.TimeoutExpired:
            code, timed_out = None, True
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [dict(a, runner=name, fullName=a['fullName'].strip())
             for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, suite_messages, timed_out


def run_suites(copy, out, label):
    backend = run_runner(
        'jest',
        ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
         '--runTestsByPath', *SUITES, '--json', f'--outputFile={out / f"{label}.json"}'],
        copy / 'backend', out / f'{label}.json', out / f'{label}.log')
    frontend = run_runner(
        'vitest',
        ['node', 'node_modules/vitest/vitest.mjs', 'run', '--pool=forks', '--maxWorkers=1', '--minWorkers=1',
         *FRONTEND_SUITES, '--reporter=json', f'--outputFile={out / f"{label}.frontend.json"}'],
        copy / 'frontend', out / f'{label}.frontend.json', out / f'{label}.frontend.log',
        env=dict(os.environ, NODE_ENV='test'))
    codes = [backend[0], frontend[0]]
    code = None if None in codes else max(codes)
    suite_messages = re.sub(r'\x1b\[[0-9;]*m', '', backend[2] + ' ' + frontend[2])
    return code, backend[1] + frontend[1], suite_messages, backend[3] or frontend[3]


def typecheck(copy, out):
    """tsc over the frontend copy (incremental across runs); returns the first lines of any error, or ''.
    Every tsconfig rule holds except noUnusedLocals/noUnusedParameters (a removed use is not a type error)."""
    result = subprocess.run(['node', 'node_modules/typescript/bin/tsc', '--noEmit', '--incremental',
                             '--noUnusedLocals', 'false', '--noUnusedParameters', 'false',
                             '--tsBuildInfoFile', str(out / 'frontend.tsbuildinfo')],
                            cwd=copy / 'frontend', capture_output=True, text=True, timeout=SUITE_RUN_TIMEOUT_SECONDS)
    if result.returncode == 0:
        return ''
    return (result.stdout + result.stderr).strip()[:600] or f'tsc exited {result.returncode}'


VITEST_ASSERTION = re.compile(r'(TestingLibraryElementError: )?(expected |Unable to find |expect\()')
# An assertion given its own message reports `<message>: expected <actual> [not ]to <matcher>` (the chai shape). Two
# controls' reds take this form (the sanitiser bypassed; event handlers kept: the corpus test names the element and
# attribute). A thrown error whose message merely contains ": expected" ("JSON parse failed: expected property
# name") lacks the chai shape and is still a thrown error.
VITEST_OWN_MESSAGE = re.compile(r'[^\n]{1,200}?: expected [^\n]*? (?:not )?to ')


def at_assertion(test):
    messages = [re.sub(r'\x1b\[[0-9;]*m', '', m) for m in test.get('failureMessages', [])]
    if test['runner'] == 'vitest':
        return bool(messages) and all(VITEST_ASSERTION.match(m) or VITEST_OWN_MESSAGE.match(m) for m in messages)
    return 'expect(' in '\n'.join(messages)


def verdict(code, tests, names, must_fail, suite_messages, timed_out):
    failing = [t for t in tests if t['status'] == 'failed']
    messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(m for t in failing for m in t.get('failureMessages', [])))
    if timed_out:
        return 'INCONCLUSIVE', f'the runner exceeded {SUITE_RUN_TIMEOUT_SECONDS} s'
    if not tests:
        return 'INCONCLUSIVE', 'no structured assertions: the suites wrote no JSON'
    if {t['fullName'] for t in tests} != names:
        return 'INCONCLUSIVE', 'the suites did not run the tests the baseline ran'
    for reason, pattern in NOT_MEASURED:
        if re.search(pattern, messages + suite_messages):
            return 'INCONCLUSIVE', reason
    thrown = [t for t in failing if not at_assertion(t)]
    if thrown:
        return 'INCONCLUSIVE', f'{len(thrown)} test(s) failed by a thrown error, not an assertion: ' + \
            '; '.join(t['fullName'] for t in thrown)
    failed = {t['fullName'] for t in failing}
    if code != 0 and failed == must_fail:
        return 'RED', 'exactly the declared tests failed, each at an assertion'
    if not failed:
        return 'MISS', 'no test failed'
    return 'MISS', f'{len(failed & must_fail)} of {len(must_fail)} declared and {len(failed - must_fail)} undeclared tests failed'


def inconclusive(what, reason):
    print(f'INCONCLUSIVE {what}: {reason}. The suites never reached their declared assertions, so this run is '
          f'no verdict; re-run the drill.', flush=True)
    raise SystemExit(INCONCLUSIVE_EXIT)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for name, edits, _ in CONTROLS:
        texts = {}
        for path, anchor, replacement in edits:
            texts[path] = once(texts.get(path, (ROOT / path).read_text(encoding='utf-8')), anchor, replacement)
        sites = [(path, anchor) for path, anchor, _ in edits]
        if len(set(sites)) != len(sites):
            raise SystemExit(f'a control names one site twice: {name}')
    sets = [frozenset(c[2]) for c in CONTROLS]
    if len(set(sets)) != len(sets):
        raise SystemExit('two controls declare the same set of tests')
    if args.describe:
        print(json.dumps([{'control': c[0], 'files': sorted({e[0] for e in c[1]}), 'mustFail': sorted(c[2])}
                          for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    for side in ('backend', 'frontend'):
        if not (ROOT / side / 'node_modules').is_dir():
            raise SystemExit(f'{side}/node_modules is missing: run npm ci in {side}/ first')
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='knowledge-console-drill-'))
    receipts = []
    database, template, original = database_names()
    # The named database is copied aside (restored at the end); the template is
    # a fresh database, migrated here, never a copy of the named one.
    database_statements([f'DROP DATABASE IF EXISTS "{template}" WITH (FORCE)',
                         f'DROP DATABASE IF EXISTS "{original}" WITH (FORCE)',
                         f'CREATE DATABASE "{original}" TEMPLATE "{database}"',
                         f'CREATE DATABASE "{template}"'])
    try:
        migrate_fresh(template)
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        (copy / 'frontend/node_modules').symlink_to((ROOT / 'frontend/node_modules').resolve(), target_is_directory=True)

        failure = typecheck(copy, out)
        if failure:
            raise SystemExit(f'the unmutated frontend copy does not type-check: {failure}')
        fresh_database()
        code, tests, suite_messages, timed_out = run_suites(copy, out, 'baseline')
        names = {t['fullName'] for t in tests}
        state, reason = verdict(code, tests, names, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            inconclusive('baseline', reason)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        for _, _, must_fail in CONTROLS:
            if not must_fail <= names:
                raise SystemExit(f'a declared test is absent from the suites: {sorted(must_fail - names)}')

        for index, (name, edits, must_fail) in enumerate(CONTROLS, start=1):
            originals = {}
            for path, anchor, replacement in edits:
                target = copy / path
                originals.setdefault(path, target.read_text(encoding='utf-8'))
                target.write_text(once(target.read_text(encoding='utf-8'), anchor, replacement), encoding='utf-8')
            failed, tests = set(), []
            try:
                failure = typecheck(copy, out) if any(path.startswith('frontend/') for path in originals) else ''
                if failure:
                    # A mutant that does not compile proves nothing: no verdict on this control.
                    state, reason = 'INCONCLUSIVE', f'the mutant does not type-check: {failure}'
                else:
                    fresh_database()
                    code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}')
                    failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
                    state, reason = verdict(code, tests, names, must_fail, suite_messages, timed_out)
            finally:
                for path, text in originals.items():
                    (copy / path).write_text(text, encoding='utf-8')
            receipts.append({'control': name, 'files': sorted(originals), 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': state == 'RED', 'verdict': state, 'reason': reason})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if state == 'RED' else state} {name} -> {len(failed)} failed ({reason})", flush=True)
            if state == 'MISS':
                for title in sorted(failed ^ must_fail):
                    print(f"   {'undeclared' if title in failed else 'missing'}: {title}", flush=True)
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        database_statements([f'DROP DATABASE IF EXISTS "{database}" WITH (FORCE)',
                             f'CREATE DATABASE "{database}" TEMPLATE "{original}"',
                             f'DROP DATABASE IF EXISTS "{original}" WITH (FORCE)',
                             f'DROP DATABASE IF EXISTS "{template}" WITH (FORCE)'])
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    survivors = [r['control'] for r in receipts if r['verdict'] == 'MISS']
    unmeasured = [r['control'] for r in receipts if r['verdict'] == 'INCONCLUSIVE']
    if survivors:
        raise SystemExit(f'{len(survivors)} of {len(receipts)} controls did not fail at their declared assertions'
                         + (f' ({len(unmeasured)} more inconclusive)' if unmeasured else '') + ': '
                         + '; '.join(survivors))
    if unmeasured:
        inconclusive(f'{len(unmeasured)} of {len(receipts)} controls ({"; ".join(unmeasured)})', 'see their receipts')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
