# Category selectors and dynamic Compartments amendment v1.5: honest match numbers and query reading

A search hit carried `score` (reciprocal-rank fusion over one admitted list,
about `0.02` on every hit) alongside amendment v1.4's `explain` bar. Printing
`score` as `"Score: 0.02"` misled readers, while `explain.sourceScore` is
released only when a caller holds every active base and project Compartment.
This amendment adds per-hit `match` numbers that every reader can compare
(`meaning` cosine and `words` query-term share), an optional `"No strong match"`
group signal once measured thresholds are set, and per-group `reading` so a
source can state how its deterministic rules read the question. It does not
represent deployment or human TST acceptance.

## 1. What changed in the schema

`selector-v2.schema.json` after this amendment: schema sha256 `257f2f101c01f9a2a1a03360e28c2634d12d5058665e853201bb827e7b6921a2`
(19,523 bytes). The v1.4 file was `fbde2a3f35f5dd7f68efc28b543991b287cd5342d8fe82c561de6e2fbfe025cc`.

The core's copy and the source's copy remain byte-identical, and each copy's
own pin test holds the value above.

Additive, optional properties:

- `$defs.result.properties.match`: `{meaning?, words, strength?, wordScoreRaw?, rules?}`,
  closed (`additionalProperties: false`, `required: ["words"]`). `words`
  (`0..1`) is the share of the query's distinct terms (`kf-bm25-v1`) present in
  the admitted note's title and text. `meaning` (`0..1`) is the semantic leg's
  best-chunk cosine when that leg found the note, and is omitted when it did
  not. `strength` (`strong` or `weak`) is sent only once measured thresholds
  are configured. `wordScoreRaw` (a finite number, which may be negative before
  index vacuuming) is the raw lexical score, released to full readers only.
  `rules` (`0..16` strings of `1..128` code points) records ordering rule notes.
- `$defs.sourceSearchResponse.properties.reading`: `{kinds, rules, hint?, reranker?}`,
  closed (`additionalProperties: false`, `required: ["kinds", "rules"]`).
  `kinds` and `rules` (`0..16` strings of `1..64` code points) name how the
  source's fixed rules read the query text. `hint` (`1..256` code points) gives
  an optional plain-text narrowing suggestion (for example searching a code
  source or opting into the archive). `reranker` (`1..64` code points, such as
  `skipped`) states when a configured re-ranker was not applied.

Unchanged: `score` (its type, its meaning and the required set), `explain`,
`authorityClass`, `superseded`, `filter`, `retrieval`, `compartment`, the
descriptor and every get shape. `$defs.result` and `$defs.sourceSearchResponse`
remain open at their outer level, so an older core ignores `match` and
`reading`, and an older source that sends neither stays conformant.

## 2. The rules

- **`score` stays in the JSON contract; planes print `"Rank n"`.** Dashboard
  cards, CLI `--explain` and MCP provenance lines identify each hit by its
  1-based `"Rank n"` within its source group and stop printing `"Score: 0.02"`
  on result cards (`score` remains in the JSON response and in the dashboard's
  expanded detail list).
- **Per-hit match line.** With `y = len(set(tokenize(query)))` under
  `kf-bm25-v1`: when `match` is present, planes show `"Meaning 0.xx"` (or
  `"Meaning not measured"` when `meaning` is omitted) joined by `" · "` to
  `"Words x of y"` (`x = clamp(round(words * y), 0, y)` when `y > 0`, or
  `"Words 0.xx"` when `y == 0`). When `match` is absent, planes show
  `"not measured"`. When `wordScoreRaw` is present, detail views add
  `"raw BM25 <value>"`. When `match.rules` is non-empty, planes render each
  rule note as plain text.
- **`"No strong match"` vs empty group.** A group with zero hits keeps
  `"no matching authorized results"` (never `"No strong match"`). A group with
  at least one hit, at least one hit carrying `match.strength`, and no hit with
  `match.strength == "strong"` shows `"No strong match"`. When no hit carries
  `strength`, `"No strong match"` is not shown.
- **Query reading.** When `reading` is present on a group, planes show
  `"Read as: <kinds>"` when `kinds` is non-empty, rule codes when `rules` is
  non-empty, `"re-ranker not applied"` when `reranker == "skipped"`, and `hint`
  when present. Every string is rendered as text (and fenced in MCP).
- **Validation.** The core keeps known keys only. A malformed `match` or
  `reading` drops that field, a malformed optional subfield inside `match` or
  `reading` drops that subfield, v1 sources never emit either field, and none
  of it drops a result or sets `invalidResults`. Both fields count against the
  whole-response byte budget.

## 3. Pins

`backend/src/__tests__/knowledgeSelectorSchemaPin.test.ts` pins the sha256
above and reads it back from this file; the source keeps the same value in its
own parity test. `fixtures-ratings-v1.5.json` is one fixture every plane (REST,
MCP, CLI, dashboard) checks, so all four agree on `"Rank n"`, `"Meaning"` /
`"Words"`, `"No strong match"`, `"Read as"` and `match.rules`.
