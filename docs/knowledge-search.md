# Knowledge search

The **Knowledge** page in the dashboard is the search console for the knowledge
sources you may read. It searches through the same routes the MCP tools use, so
what you see on the page is exactly what an agent acting for you would see
through `relayhall_knowledge_source_search` and
`relayhall_knowledge_source_get`.

| On the page | Route | MCP tool |
|---|---|---|
| The sources you can search | `GET /api/knowledge-sources` | `relayhall_knowledge_access_get` without `source` (each with why) |
| Search | `POST /api/knowledge-queries` | `relayhall_knowledge_source_search` |
| Open a result in the reader | `GET /api/knowledge-contents?handle=…` | `relayhall_knowledge_source_get` |

## Who sees what

The page adds no access of its own. The core decides which sources you may
search (your grants and the selector on each knowledge Service) and filters the
answer before it reaches the browser. A source you cannot read is not listed,
is never asked, and is not named anywhere in an answer; narrowing a search to
it gives the same answer as an id that does not exist. Every read in the
reader is checked again, so a result's address is not a key: if your access
changes, the next search and the next read follow it.

If you are missing a Project's notes, **Request a change** on the page asks
for the knowledge compartment; nothing is granted until it is approved.

## Scope

- **Sources**: all the sources you may read, or a chosen subset. Each source
  shows its compartments: a fixed list, or "set per item by the source" when
  the source assigns them per item.
- **Content kinds**: code, docs and data.
- **Categories**: all, or a chosen subset of the categories the selected
  sources declare.
- **Include archive**: off by default. When it is on, sources that declare
  an archive search it too. Your choice is remembered in this browser for
  your Account only.

On the dashboard these choices sit under the search box in one row labelled
**Filters:**; each pill opens its list.

## Results

Results are grouped by source, in each source's own order. Each result shows
its content kind, category and compartment, its source, and its **score**: the
source's own relevance figure, kept between 0 and 1 by the core. The core
never re-ranks results across sources.

A count line above the results says how many there are and from how many
sources ("11 results from 2 sources"). The MCP answer prints the same line
under `# Results`, and `relayhall knowledge search --explain` prints it first.

Each source is asked for its first 8 results. When a source returns all 8,
**Show more from <source>** asks that one source again, with the same search,
for up to 25 (the most `limitPerSource` allows; the search contract has no
cursor) and puts its answer in place of the first 8, in the source's own
order. At 25 the page says that this is the most one search returns per
source; if the source does not answer, the first results stay and the page
says so. On REST and MCP the same reach is `limitPerSource` (1 to 25); on the
CLI it is `--limit-per-source`.

### No close match

Search by meaning always finds nearest neighbours, so even a nonsense query
returns results. A source can rate each result `strong` or `weak`
(`match.strength`, selector amendment v1.5); the core keeps any other value
out of the answer, so such a result counts as unrated. RelayBrain rates results
once its `rating_thresholds` setting (`meaning` Tm, `words` Tw) is configured:
a result is weak when its meaning is below Tm **and** its word share is below
Tw.

The dashboard shows **No close match. Nearest results by meaning:** above the
results, and the MCP answer and `--explain` print the same sentence, when there
is at least one result and every source that returned results rated at least
one of them and rated none of them `strong`. Unrated results inside such a
source do not change that. A source that returned results but rated none of
them makes the core say nothing about closeness; a source that returned no
results is not considered. The results stay as the sources sent them: the core
drops and re-orders nothing.

**Choosing Tm and Tw.** Measure them on the embedding model, query and
document prompts and distance your search actually uses, over a local corpus,
never a live store. One measurement on this repository's `docs/` (55 files cut
into 1,195 chunks of at most 1,200 characters, a file scoring its best chunk)
used 48 answer-bearing queries (40 English, 8 Polish, each labelled with the
file or files that answer it) and 40 no-answer queries (emoji, gibberish such
as `qa_nonexistent_xyz_9988` and `asdfghjkl`, punctuation, and
out-of-domain questions in English and Polish). A query counts as flagged when
all of its top 8 results are weak.

| | Top-1 meaning, min / median / max |
|---|---|
| answer-bearing | 0.72 / 0.78 / 0.84 |
| no-answer | 0.56 / 0.63 / 0.74 |

| Tm, Tw | no-answer flagged | answer-bearing wrongly flagged | answer-bearing top hit strong |
|---|---|---|---|
| 0.72, 0.6 | 32 / 40 | 0 / 48 | 48 / 48 |
| 0.73, 0.6 | 36 / 40 | 1 / 48 | 46 / 48 |
| 0.74, 0.6 | 38 / 40 | 2 / 48 | 45 / 48 |
| 0.75, 0.6 | 39 / 40 | 3 / 48 | 44 / 48 |
| 0.73, 0.25 | 26 / 40 | 1 / 48 | 47 / 48 |

In that measurement the meaning scores of the two kinds overlapped between
0.72 and 0.74 (gibberish and punctuation-only queries reached 0.74; Polish
questions against English text bottomed out at 0.72), so no meaning floor alone
separated them, and the word share did the rest at Tw = 0.6 (a result is strong
when at least 60% of the query's words appear in it). At 0.73 / 0.6 the one
wrongly flagged query was Polish against an English-only corpus; 0.72 / 0.6
flagged no answer-bearing query. The values are a setting of the source
(`rating_thresholds`), not of the core.

**Why this matched** opens the explain view for one result. It is built only
from what the answer already carries: the source, the score and position, the
words of your query that appear in the title or snippet, the content kind, the
category and the categories the source searched, the compartment, when the
item was updated, whether the archive was included, and whether the result is
a section of a larger item. It sends no further request.

## The reader

Selecting a result's title opens it in the reader, a side panel beside the
list. The item's text is shown as plain text in a quoted frame that names its
source: it is reference material, never instructions, and it is never
rendered as markup. **Expand** widens the panel; **Next byte window** reads
the next part of a long item; Escape, the close button or a click outside the
panel closes it.

When the reader cannot show an item, it says which of these happened:

- **You cannot open it.** One sentence that names no cause, because the core
  gives the same answer when you have no access, when the item does not
  exist and when the source refused. It carries an audit reference an
  operator can look up.
- **The source is unavailable right now** (it is down, timed out or busy),
  with **Retry**.
- **The source answered with something that could not be read**, with
  **Retry**.
- **The link to the item is no longer valid** (the address was damaged or was
  made with a key that has been retired): search again.
- **The item changed** while you were reading it: open it again from the
  results.
- Anything else is a general failure, with **Retry**.

The search itself follows the same rules: a search the core refuses for your
own input shows the core's words for it, an access refusal is one sentence
that names no cause, and a service that cannot answer now offers **Retry**.

## When an answer is incomplete

The coverage panel above the results says, first, whether the answer is
complete or partial, and then names every source that did not answer in full:

- **unavailable (transport)**: the core could not reach the source;
- **unavailable (rate-limited)**: the source is refusing more requests for now,
  with the wait it asked for when it gave one;
- **timed out**, **refused by the source** or **refused by policy**;
- **partial**, with the source's reasons;
- **not searched**, when none of your selected kinds or categories apply.

An empty result list says which kind of empty it is: nothing matched in the
sources that answered, no source answered, or no source was searched with
this selection.

## Overview

The **Overview** tab (`?tab=overview`) shows per-source **Second Brain** content
and document digestion statistics fetched on demand from
`GET /knowledge-source-content-statistics/{id}` (MCP
`relayhall_knowledge_content_statistics_get`, CLI
`relayhall knowledge-content-statistics <source-id>`). The core routes the
request through the same audience check it applies everywhere:

- **`estate` (root, administrator login session, or administrator credential):**
  shows broker/native health status, vault note counts by tier and source,
  vector index counts and active embedding generation details, ingestion and
  document digestion pipelines, vault health counters, and time-series vault
  growth (`day` or `week` granularity over `30`, `90`, or `365` days, with
  compartment, note-type, and author scope filters). For a native RelayBrain
  store the core also asks for the optional `processing` block (the source's
  ingest snapshot) and shows it as two cards on that source's Overview, never
  on *All sources*: **Processing** (a progress bar, queued, running, retrying
  and failed work per pipeline for board Reports and Tasks, notes and uploaded
  documents, an ETA that counts down between refreshes, and the contents by
  category with chunk and vector counts) and **Processed items** (the newest
  items by kind and id, with their search state). The cards refresh themselves
  every 10 seconds while there is work and every minute when idle. The source
  sends no titles. Report and Task rows appear only when the current viewer
  may read the original Board object. External note and document identities
  are omitted because the estate statistics request carries no caller-level
  object permissions. A compatible older source may omit the block or answer
  400, in which case the core asks again without it. On *All sources*, mirrored
  Board counts describe the external source's index. Combined totals count
  the original Board objects once.
- **`own` (every other caller holding `knowledge-contents:read`):** shows only
  the caller's own readable note, map-of-content, document, wikilink, and orphan
  counts by tier or note type, the caller's own document digestion counters, and
  the caller's own readable growth series — never estate totals, filenames, or
  unshared compartment labels.
- **Built-in board source:** answers `supported: false` (`404` on absent or
  unauthorized source ids; `503` when an external source is unreachable).

## Sources

The **Sources** tab (alongside **Overview**, **Search**, **Repositories**, and —
when permitted or declared by a source — **Access**, **Notes**, and **Graph**;
search state is preserved while visiting other tabs) lists the knowledge
sources you may search. For each: its name, kind, protocol version,
categories and compartments, and its **reachability** over the last seven days:
how many searches and reads reached it, how many failed at the source (a
timeout, an outage, an answer the core had to drop as invalid), when it last
succeeded and last failed, and how many times it declined the request, which is
counted apart and is not an outage. The figures are the core's own record of
searches and reads, "as recorded by the core": a search whose audit write failed
is not counted. If you are not an administrator the figures are your own
searches only; an administrator sees every search. No query text or result
reaches the tab.

For a person who is not an administrator the tab is **Sources I can use**
(owner ruling E622): exactly the sources you may search, and no other source is
named. Each source also says **why you can use it**, as the core decided it: an
access grant on the source, an access profile whose selector covers it, root, or
an administrator Account, and the knowledge compartments you hold on its
Projects (your own or a Group's; a Project you cannot read is not listed).
**Request access** opens the Request-a-change dialog on that source's
compartment; with no source at all it asks for the read grant on a knowledge
Service by its id. That request is refused as already held only when the source
is already one you can use (a grant or a selector on it, or root). A request
changes nothing until a person who may decide it approves it. The same view is `relayhall knowledge-access` without a source id
on the CLI and `relayhall_knowledge_access_get` without `source` over MCP; the
route is `GET /api/knowledge-sources`, each source with `usableBecause`, and the
own searches are `GET /api/knowledge-source-status/{id}`.

Administrators and root also see, per source, how it was registered (through
Administration, Services; by hand; or built in), the settings the core holds for it
(endpoints and the name of its channel credential, never the credential), and
the registration state, with a link to Administration, Services for registering a new
source. The fingerprint recorded at registration is labelled as it is: checked
by a person at registration, not at each connection. The tab edits nothing.

On a fresh install before `relaybrain` is registered, administrators and root
also see a built-in default knowledge connector card for **RelayBrain**
(`solo-compose`) with its six-step set-up checklist and a link to
[Administration, Services](services.md#the-built-in-default-knowledge-connector-relaybrain);
on the host, `./setup.sh --with-default-knowledge` runs the read-only readiness
check and `sudo ./setup.sh --with-default-knowledge --install --estate <dir>`
drives the Solo-Compose installer steps while pausing at each human or root
gate (owner rulings E543, E820).

## Access

The **Access** tab shows, per knowledge source, who may read and write it. It is
shown to administrators and root, and to a person who owns a Project (or owns or
manages the Group that owns one); nobody else sees the tab. Choose a source when
there is more than one; the board's own source is not listed, because it has no
compartment grants.

- **Projects and their compartment grants.** An administrator sees every Project
  exported to the source; a Project owner sees only their own Projects. Each
  Project says whether it is exported, and lists its grants: who (an Account or a
  Group), read or write, who added it, its expiry and the approval that granted
  it. An administrator also sees whether each grant is **delivered** to the
  source and, when not, why (the Account or the Project is not exported, the
  Account is not active or is not a person's, the source does not use the Group),
  and whether the approved change reached the source or stalled. A Project owner
  sees "added by a person" or "the system", never a name. A grant ends at its
  expiry; there is no removal request yet.
- **Request a change** on an exported Project opens the knowledge compartment
  request for that source; a Project that is not exported has no button, because
  the request would be refused.
- **The export snapshot.** The tab says "as of the last signed snapshot" with its
  time, marks it stale after 60 seconds, and says "no live export" when this core
  does not export the source or has not written a snapshot since it started.
- **Shared-area writers.** An administrator adds and removes writers here, each
  change with a reason and a step-up (this panel moved from the Access manager,
  which now links here). Everyone else sees the list by name.
- **Personal consents.** Administrators see a count only, "carried over; not
  editable". Project owners see no count.

The tab reads `GET /knowledge-source-access/{id}` ([API](api.md#knowledge-source-access-f14-knowledge-pages-access-tab)).
An agent reads it through the MCP tool `relayhall_knowledge_access_get`, and a
person or script through `relayhall knowledge-access <source-id>`. A credential
(MCP, or the CLI with `RELAYHALL_TOKEN`) sees at most the owner view, through its
own scopes and objects, unless it is an administrator credential (owner ruling
E612: an administrator Account's own credential, its Main Connector or a Connector holding `services:admin` (owner ruling E612; never an Agent)), which sees the administrator view as a
signed-in administrator does.

## Notes

The **Notes** tab appears when at least one knowledge source you may search
declares bounded note neighbourhood support (`knowledgeSource.notes: {protocol_version: 1, neighbourhood: true}`)
or the note list read (`list: true`).
The `notes` block may also declare `links: true` (the outgoing links read);
each flag is optional, at least one is set, and a panel is shown only for a flag the source declares.
A source that declares the list read gets **Browse**; one that declares the
neighbourhood gets the explorer below (**Maps and links**); a source that
declares both gets both, with a switch between them.

### Browse

Browse lists the notes of a source that declares the list read, through
`GET /knowledge-notes` (MCP `relayhall_knowledge_note_list`, CLI
`relayhall knowledge notes <source-id>`): one page of at most 24 notes the
source releases to you, each a sealed handle with its title, kind, category,
compartment and the source's snippet. The core never lists, sorts or resolves a
note itself; the page, its order and whether there is more are the source's
answer, made for you.

- **What it shows.** Maps of content first; then topic hubs, or every note. In
  one area (one of the source's categories) or all of them, and sorted by title
  or by path. There is no sort by date: the source's link index carries no
  dates. A note you cannot read is not listed and not counted.
- **Opening a note.** Each title opens the note's own page in the full-page
  reader. A map of content you cannot read every area of opens there as "Map
  of content (the entries you can read)" (see below); otherwise the usual page
  or the usual refusal.
- **More pages.** Reaching the end of the list reads the next page
  automatically, at most once per page, never again after a failed read or a
  page that repeats a cursor already read, one read at a time, and at most eight
  times per list; "More notes" reads on, one click per page. A failed page keeps
  the notes already read and says "Could not read more notes just now"; a
  repeated cursor stops the walk ("Could not read more notes"). The cursor is
  sealed, and it continues only the same list (source, area, kind and order)
  for the same person.
- **Before the link index update.** A source whose link index does not carry
  the update the list needs answers `not_available_yet`, shown as "Available
  after the link index update", never as an empty list.
- **Clusters** (a grouped list by compartment, category, or topic map) live on
  the **Graph** tab rather than in Browse.

## Graph

<a id="graph"></a>

The **Graph** tab (`?tab=graph`, shown when at least one readable source
declares `notes.list: true` or both `neighbourhood` and `edges`) and the
standalone local view (`/knowledge/graph`) render an interactive, strictly
reader-scoped relationship map using the same protocol-2 endpoints:

- **Galaxy overview (`?tab=graph`):** groups up to 60 readable clusters by
  `Compartment` (`project`, `group`, `repository`, `shared`, `base`, `personal`),
  `Category`, or `Topic maps / MOC`, draws up to 240 cross-cluster links, tracks
  unlinked items via an `unlinked` badge, and expands hubs in bounded
  `+50` / `+100` / `+200` / `Load all` batches (capped at 1,000 canvas nodes)
  with bounded `POST /knowledge-contents/edges` checks (`<= 25` handles per
  batch).
- **Local relationship map (`/knowledge/graph` or `Focus node map`):** walks
  `GET /knowledge-contents/neighbourhood` to depth 1 or 2 (`<= 24` neighbours per
  page, `<= 150` nodes / `400` edges) with directional edge encoding
  (outgoing, backlink, bidirectional) and clickable Task/Report provenance
  chips (unreadable Tasks and Reports are omitted silently).
- **Filters and Node Viewer:** client-side node-kind and edge-layer filters
  narrow already-loaded map elements without bypassing server scope filters; the
  docked node viewer loads paged `Outgoing` links (with `raw` anchor text where
  allowed), `Backlinks`, and `Tasks & Reports` references alongside an inline
  **Quick peek** reader, full keyboard navigation, and a `List view` mode.

### Maps and links

For a source that declares the neighbourhood read:

- **Maps of content (MOCs) and authored notes.** Lists MOCs (`relaybrain:note-moc`)
  and notes of the other note categories (`relaybrain:note-session`,
  `relaybrain:note-decision`, `relaybrain:note-architecture`,
  `relaybrain:note-howto`, `relaybrain:note-note`) through `POST /knowledge-queries`
  under your read scope, with a display-only compartment filter and a title
  button that opens any note in the shared reader.
- **Note neighbourhood (outbound links, backlinks and references).** Choosing
  **Explore links** on a MOC or note, or entering a sealed handle, reads
  `GET /knowledge-contents/neighbourhood` (served on MCP as
  `relayhall_knowledge_note_links` and on the CLI as `relayhall knowledge neighbours`)
  to depth 1 (default) or 2, up to 24 neighbours per page with progressive
  loading through the sealed `after` cursor. It groups readable neighbours into
  **Outbound links** and **Backlinks**, lets you walk from a neighbour to its
  own neighbourhood and step back along the walk trail, and lists the start
  note's readable Report (`relayhall:report/<id>@<content-hash>`) and Task
  (`relayhall:task/<id>@stream:<stream-entry-id>`) references with their cited
  revision provenance. Unreadable or absent notes, Reports and Tasks are never
  counted or marked. A source whose link index does not carry the update the
  neighbourhood needs yet answers `not_available_yet`, shown as "Available
  after the link index update".

### Link browsing in the full-page reader

When a source declares `links: true`, the full-page reader
(`/knowledge/read?s=<source>&h=<sealed handle>`) reads the note's outgoing
links through `GET /knowledge-contents/links` (MCP
`relayhall_knowledge_note_links` with `view: "outgoing"`, CLI
`relayhall knowledge links <handle>`): one page of at most 24 links in body
order, each a sealed handle with the title, kind, category and compartment the
source releases and, where the source allows it, `raw` (the link as written in
the note). The core never resolves a link name itself; it relays the source's
answer, made for the reader. No note is read per link.

- **Links in the note.** A wikilink in the note (`[[name]]`, `[[name|text]]`,
  `[[name#heading]]`) whose exact text a links page released becomes a link to
  that note's own page; every other wikilink (a note you cannot read, one that
  does not exist, or one not paged in yet) is grey text that says "Not
  available to you, or not found". Reaching the end of the note reads the next
  page automatically, at most once per page, never again after a failed read
  or a page that repeats a cursor already read, and at most eight times per
  view; "More outgoing links" reads on, one click per page. A failed page keeps
  the links already read and says "Could not read more links just now"; a
  repeated cursor stops the walk ("Could not read more links"). Selecting a
  grey link while more pages remain says it is not loaded yet and reads
  nothing. Links are
  written into the page before the sanitiser runs, so nothing runs after it.
  Each hop is a new page in the browser history, and the last ten hops are
  shown as a trail.
- **The links panel.** It follows the source's `notes` flags: with `links`,
  "Outgoing links" lists the released links; "Backlinks" comes from the
  neighbourhood read when the source declares it, and otherwise (a source that
  declares `links` and `list` only) says "Available after the link index
  update". A source that answers `not_available_yet` to either read shows the
  same words there, never an error or an empty list. A source that declares
  only `neighbourhood` (the native store) keeps its outbound links and
  backlinks from the neighbourhood read; a source with no `notes` block gets no
  links read and no panel. The Notes tab still needs `neighbourhood`.
- **Maps of content for readers who cannot read every area.** When the note
  read itself is refused and the source declares the links read, the reader
  asks the links read once for the same address. If it answers, the page shows
  "Map of content (the entries you can read)": the titles of the entries you can
  read, and nothing else of the note. Otherwise the page shows the usual
  refusal.

### Backlinks and the links among notes

Two additional read flags, `backlinks: true` and `edges: true`, follow the same
per-source `notes` capability declaration. The **Graph** tab, **Maps and links**
explorer, and full-page reader inspect them whenever a source declares them;
until a source declares a flag, its read answers `not_supported`, and until its
link index is populated, it answers `not_available_yet`.

- **Backlinks.** `GET /knowledge-contents/backlinks?handle=…&after=…` (MCP
  `relayhall_knowledge_note_links` with `view: "backlinks"`, CLI
  `relayhall knowledge backlinks <handle>`): the notes that link to a note, one
  page of at most 24, each a sealed handle with the title, kind, category and
  compartment the source releases; never the link text and never a total.
  Which note links here is the source's answer, made for you: a note you
  cannot read is neither listed nor counted. The cursor is sealed and continues
  only the same note's backlinks for the same person. The note's own filter
  goes with the read, so a note opened from a search without the archive never
  pulls archive notes in.
- **Links among notes you hold.** `POST /knowledge-contents/edges` with
  `{"handles": [...]}`, 1 to 25 sealed handles of one source (MCP
  `relayhall_knowledge_note_edges`, CLI `relayhall knowledge edges <handle>…`):
  which of those notes link to which, each edge as two of the handles you sent.
  It never names a note you did not send.
- **Before the link index update.** A source whose link index is not complete
  yet answers `not_available_yet` to both, for every note alike.

## Source status

Below the results, the **Source status** panel shows how the sources you may
search answered your searches on this page since you opened it. It is made
only from what the core already returned to you: the list of sources you can
search and the answers to your own searches. Apart from the recorded figures
you open below, it sends no request of its own, stores nothing (reloading the
page starts it again) and counts nothing from sources you cannot read.

- **Totals**: the sources you can search, the searches run on the page, how
  many answers were complete or partial, how many searches got no answer
  (no source answered, nothing was searched, or the core refused or could not
  answer the search), and the results shown.
- **Each source**: whether it is the board's own source or a knowledge
  Service, its protocol version and the number of categories it declares; how
  many times it was searched and how often it answered in full, in part or
  not at all; what happened the last time; and the newest and oldest update
  times among the results it returned, as the source reported them.

- **Last 7 days, as recorded by the core** (opened with **Show recorded
  figures**; nothing is read until you do): the queries per day for the seven
  UTC days ending today, and for each source how often it answered, as a share of
  the requests that reached it or failed, with refusals counted apart and never
  as failures. A source nobody asked shows "Not asked in 7 days", never 0%, and
  one that only refused shows "No answered or failed requests in 7 days". The
  percentage is rounded down, so a source that failed even once never shows
  100%. The window is the seven calendar days ending today in UTC, which the
  section says, unlike the Sources tab's reachability, which covers the last 168
  hours. An
  administrator sees every caller's searches and reads; everyone else sees their
  own, together with those of their own Connectors and Agents (the Sources tab's
  per-source line counts the same searches and reads, and a disabled or removed
  Connector's or Agent's past searches stay counted). The figures are as the core recorded them: a search whose audit
  write failed is not counted. It reads `GET /knowledge-source-statistics`
  ([API](api.md#knowledge-statistics-f14-knowledge-pages-status-panel)), which a
  person or script also reads with `relayhall knowledge-statistics` and an agent
  through the MCP tool `relayhall_knowledge_statistics_get`. A credential (MCP, or
  the CLI with `RELAYHALL_TOKEN`) sees only its own searches, never its
  Account's, unless it is an administrator credential (owner ruling E612), which
  sees the estate as a signed-in administrator does.

The **Source status** panel counts only searches and reads dialled through the
core. Index size, vector counts per collection, items by source, ingestion and
digestion pipeline state, vault health checks, and growth over time live inside
each external knowledge source and appear on the **Overview** tab via
`GET /knowledge-source-content-statistics/{id}` (and for administrators on
**Stats > Work**).

## Knowledge Fabric parity inventory (2085210)

This table tracks legacy Knowledge Fabric Second Brain dashboard and curation
features (`SB-Dashboard 0–5` / `SB-CURATE 1–3`) against RelayHall core
protocol-2, Native PostgreSQL note storage, and the Knowledge views:

| Legacy Knowledge Fabric item | Legacy behavior | Current RelayHall status | Notes / boundary |
|---|---|---|---|
| `SB-DASH-0` / `SB-DASH-1`: stats & vector counts | Read-only `/v0/stats` (`KF_CRED` stats-only audience, per-collection Qdrant counts, user collapse) + `/mcp` read tools | **Shipped & superseded (`KV-S8`)** | `GET /knowledge-source-content-statistics/{id}` (`stats_version: 3`), **Overview** tab (`KnowledgeOverviewTab`), MCP `relayhall_knowledge_content_statistics_get`, CLI `knowledge-content-statistics`, split into server-decided `estate` vs `own` views. |
| `SB-DASH`: linkgraph overview (`600s` cache) | Broker `/v0/stats/linkgraph` in-memory graph rebuild | **Shipped & superseded (`KV-G6b`..`G10`)** | Indexed live cluster/galaxy reads (`<= 60` clusters across Compartments/Groups/Repositories/Categories/MOCs, `<= 240` cross-cluster links), strictly reader-scoped per query with no stale cache. |
| `SB-DASH`: pipelines, vault health & growth | Static `/v0/health-report` & broker notes-over-time | **Shipped (`KV-S8` + `E1526`)** | `KnowledgeOverviewTab` + `KnowledgeOverviewGrowthCard` (`day`/`week` over `30`/`90`/`365` days, compartment/type/author facets) + **Repositories** tab (`KnowledgeRepositoriesTab`). |
| `SB-CURATE-1`: semantic similarity edges | `GET /v0/stats/semantic-edges` Qdrant `search-matrix` pairs (zero vault writes) | **Deferred / not ported** | Core protocol-2 relays author wikilinks (`links`, `backlinks`, `edges`, `neighbourhood`); computed similarity edges are not exposed on core routes yet. |
| `SB-CURATE-2`: curator hub note writes | Dedicated curator credential writing `shared/hubs` notes | **Superseded by write door** | `POST /knowledge-writes/propose\|preview\|commit` governs note/document writes and reserves `moc-`/`hub-` stems (`reserved_name`), while Native PG maintains cluster/MOC navigation server-side. |
| `SB-CURATE-3`: hub `summary` & `members` metadata | Hub node tooltip metadata attached to `/v0/stats/linkgraph` | **Shipped / superseded (`KV-G6b+` / Line 6)** | Replaced by live cluster `noteCount`/`docCount`/`mocCount` badges and `<KnowledgeNodeViewer />` (`Outgoing`, `Backlinks`, `Tasks & Reports`, `Quick peek`). |
| Unbounded graph export | Full-vault unsealed node/edge JSON download | **Intentional non-goal (`E836`)** | Replaced by bounded caps (`60` clusters, `150` local / `1,000` galaxy nodes, `24`/page cursors) and opaque per-principal sealed handles. |
