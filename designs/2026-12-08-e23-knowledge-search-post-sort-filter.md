# E23 Design: Knowledge Search Post-Retrieval Sorting & Filtering

**Status:** Draft for Owner Sign-Off (`0` runtime code changes in this commit)  
**Scope / Tracking:** `dc7961fc` (`E23`), owner `E110` planning  
**Baseline:** `origin/main` (`86ab6321`)

---

## 1. Problem Statement & Current Code Bindings

RelayHall's Knowledge Search console supports pre-retrieval query narrowing before sending `POST /api/knowledge-queries`, then renders results strictly in source order (`Combined` interleaved or `By source`). Once results return, readers have no way to re-sort or slice those returned hits locally without re-running queries across sources.

| Surface / File | Current Binding | Observed Behavior |
|---|---|---|
| Search Console UI | `frontend/src/pages/KnowledgePage.tsx:161-163, 258, 463-551` (`knowledgeSearchBody`, `resultsView`, `interleaveKnowledgeGroups`, `showMore`) | Pre-retrieval filters only (`Sources`, `Kinds`, `Categories`, `Include archive`, `Show older versions`). `.knowledge-results-header` (`:526-529`) offers only `Combined \| By source`. |
| Search Read Model | `frontend/src/components/knowledge/knowledgeModel.ts:4-12, 55-77, 251-278, 458-549` (`KnowledgeHit`, `ratingView`, `explainHit`) | Every `KnowledgeHit` already carries `score`, optional `updatedAt`, `contentKind`, `category`, `compartment`, `authorityClass`, `superseded`, `explain`, and `match`; `knowledgeModel.ts` comments state *"nothing here removes, adds or reorders a result"*. |
| Core Fan-Out & Budget | `backend/src/routes/knowledge.ts:588-700`, `backend/src/services/KnowledgeFanoutExecutor.ts:733-770`, `backend/src/services/KnowledgeResultValidator.ts:292-301, 414-415` | Core clamps `score` to `[0,1]`, normalizes `updatedAt` ISO timestamps, sorts **groups** by `kindPriority()` + `sourceSlug`, keeps each source's hits in source order, and applies `KNOWLEDGE_RESPONSE_MAX_BYTES` (`Show more` raises `limitPerSource` to `25` for one source). |
| CLI & MCP Parity | `cli/relayhall:11928-11945`, `backend/src/mcp/registry.ts:3570-3587` (`relayhall_knowledge_source_search`) | Both pass `POST /knowledge-queries` unchanged and print grouped coverage-first answers; `relayhall_knowledge_source_search` model text is digest-pinned in `c4McpPostureGate.test.ts`. |

---

## 2. Design Specification (`E23`)

### 2.1 Scope Boundary (Pure Client-Side Refinement, Zero Authority Shift)

1. **No Core Protocol / MCP Churn:** Keep `POST /api/knowledge-queries`, `KnowledgeFanoutExecutor.ts` policy concealment, `KNOWLEDGE_RESPONSE_MAX_BYTES`, and `relayhall_knowledge_source_search` unchanged (`0` migrations, `0` changes to `MODEL_FACING_TEXT_DIGEST`).
2. **Operate Only on Fetched `answer.groups`:** Post-retrieval sorting and filtering slice/reorder *already-authorized, already-returned* `KnowledgeHit` entries inside `KnowledgePage.tsx` (with pure helper functions in `knowledgeModel.ts`), making **zero** additional network requests and claiming nothing about hits omitted by `limitPerSource` truncation or compartment policy.

### 2.2 Post-Retrieval Controls (`.knowledge-results-header`)

Place compact post-retrieval controls alongside `ResultsView` (`KnowledgePage.tsx:526-529`), visible whenever `answer && cov` is present and `total > 0`:

1. **Sort Selector (`postSort`):**
   - `source-order` *(default)*: Preserves exact current behavior (`interleaveKnowledgeGroups` in `Combined`, native per-source rank in `By source`).
   - `score-desc`: Sorts by normalized rating ratio (`explain.sourceScore / explain.sourceScoreMax` when present per `ratingView`, falling back to `hit.score`), with deterministic tie-break on original source group + source rank; unscored hits sink last.
   - `updated-desc`: Sorts by `Date.parse(hit.updatedAt)` descending; hits missing `updatedAt` sink last.
   - `authority`: Orders `canonical` -> `wrap-up` -> `human-authored` -> `agent-derived` -> unset, tie-broken by score then source rank.
   - `title-asc`: Orders by `cleanKnowledgeTitle(hit.title)` locale-aware ascending.
   - **Combined vs By-Source Semantics:** In `By source` mode, sorting applies strictly *within* each source section (keeping group headers and `Show more` controls intact). In `Combined` mode with `postSort !== 'source-order'`, visible hits render in one sorted list with an inline provenance note stating that source scores and scales differ across sources (consistent with `explainHit` at `knowledgeModel.ts:493-495`).

2. **Post-Retrieval Filters (`PostFilters`):**
   - **Source subset:** Narrow displayed hits to one or more sources present in `answer.groups` (derived solely from answered groups).
   - **Content kind / Category:** Quick toggles populated exclusively from `contentKind` / `category` values present in `answer.groups`.
   - **Authority / Match / Version / Read state:**
     - `authorityClass` subset (`canonical`, `wrap-up`, `human-authored`, `agent-derived`)
     - `strongOnly` (`match?.strength === 'strong'`; disabled/omitted if no source in `answer` emitted `match.strength`)
     - `hideSuperseded` (`!hit.superseded`)
     - `unreadOnly` (`!openedHandles.has(hit.handle)`)

### 2.3 Honesty, Truncation & Provenance Invariants

1. **Coverage & Counts Stay Truthful:** `Search coverage` (`KnowledgePage.tsx:479-486`) continues rendering the unaltered core `answer.coverage` and `auditRef`. The results header distinguishes returned vs filtered counts (e.g. `"18 results returned · showing 5 matching post-filters"`), and `0` visible matches renders a non-error status state with a `"Clear post-filters"` action (`showMore` remains attached to the unfiltered group count `g.results.length >= limit`).
2. **Original Rank Preserved in `explainHit` & Cards:** Every rendered card keeps its original source-returned rank (`Rank <originalRank>` or `"Shown #i · Source rank #orig"`) passed into `explainHit` (`KnowledgePage.tsx:385`), so post-sorting never misrepresents how the source ranked the result.
3. **Resets & History (`KV-8`):** Post-retrieval controls reset cleanly (or stay scoped to `answer`) when a new `runSearch()` executes so stale post-filters never silently hide hits on a fresh query; `Show more from <source>` (`KnowledgePage.tsx:389-409`) re-applies active post-filters automatically over the newly expanded group.

---

## 3. Verification & Test Plan

- **Unit Tests (`knowledgeModel.test.ts`):**
  - Deterministic sorting across `source-order`, `score-desc` (both `sourceScore/sourceScoreMax` and `score` fallback, plus missing-score sink), `updated-desc` (missing `updatedAt` sink), `authority`, and `title-asc`.
  - Filter predicates (`source`, `contentKind`, `category`, `authorityClass`, `strongOnly`, `hideSuperseded`, `unreadOnly`) leaving original `groups` immutable and preserving `origRank` (`1..N`).
- **Page / Component Tests (`KnowledgePage.test.tsx`):**
  - Zero extra `POST /knowledge-queries` requests on post-sort/filter changes; `Search coverage` and `Show more` use unfiltered counts; `"Clear post-filters"` restores all fetched hits; `explainHit` continues reporting original source rank; `Show more` merges additional hits through active post-filters without losing filter state.
- **Static Gates:** `npx tsc --noEmit` (frontend), `python3 scripts/check-doc-terminology.py`, `python3 scripts/check-public-allowlist.py`.

---

## 4. Open Questions for Owner Sign-Off (`E110`)

1. **Reset vs Persist Post-Filters Across Searches:** Should `postSort` and `PostFilters` reset to defaults on every new `Search` submission (preventing accidental hidden results), or keep `postSort` sticky while resetting facet filters?
2. **URL Addressability (`KV-8`):** Should `postSort` (e.g. `&sort=updated-desc`) be written into `knowledgeViewSearch` so opening a note in the full-page reader and navigating back restores the sort order, while keeping ephemeral facet filters local to session cache?
3. **CLI Flag Parity (`cli/relayhall knowledge search`):** Should CLI `knowledge search` remain pure core JSON (`cli/relayhall:11989`, grouping & coverage untouched) or optionally accept client-side `--sort` / `--unread` formatting flags on top of `--explain`?
